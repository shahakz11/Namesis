/**
 * Home Screen (`screen === "home"`).
 *
 * - Hero logo + tagline + DB badge
 * - 1-click "שחק/י לבד מול בוטים" (Solo Quick Play)
 * - Join Existing Room card (with sanitized `?room=` deep-link, auto-uppercase code, proper labels)
 * - Create Host Room CTA
 * - Patchable joining/error state without ever wiping `#inp-room` or `#inp-nick`!
 */

import {
  Bot,
  Calendar,
  ChartColumn,
  Check,
  Clock,
  Crown,
  Download,
  Eye,
  Flame,
  LoaderCircle,
  LogIn,
  Play,
  RotateCcw,
  Share2,
  Sparkles,
  SquarePen,
  Users,
  WifiOff,
  X,
} from "lucide";
import { NAMES_DB_COUNT, US_NAMES_DB_COUNT } from "@/data/namesMeta";
import { formatDailyCountdown, getMsUntilNextDailyReset } from "@/engine/dailyDate";
import type { DailyRoundOutcome } from "@/engine/dailyRarity";
import {
  getLocale,
  getLocaleDir,
  isDeferredEnglishCatalogLoaded,
  isDeferredHebrewCatalogLoaded,
  t,
} from "@/i18n";
import { generateFriendlyNickname } from "@/i18n/friendlyNicknames";
import type { RulePresetDeepLink } from "@/network/rulePresets";
import type { DailyChallengeResult, SoloCareerStats } from "@/network/storage";
import { type DailyChallengeDeepLink, extractRoomCodeFromUrl } from "@/network/url";
import {
  type CountryCode,
  DEFAULT_COUNTRY_CODE,
  DEFAULT_PLAYER_AVATAR,
  GAME_COUNTRIES,
  type GameCountry,
  type PlayerAvatar,
  type RoundPhase,
  resolveGameCountry,
  sanitizeRoomCode,
} from "@/types";
import { announcePolite } from "../announcer";
import { createAvatarControlGroup } from "../components/avatarControlGroup";
import { createDailyRarityGrid } from "../components/dailyRarityGrid";
import { createRecoveryActionButton, createRecoveryBanner } from "../components/recoveryBanner";
import { createDailyRolloverController, type DailyRolloverController } from "../dailyRollover";
import { isIosInstallMode } from "../deferredPwaInstall";
import {
  decorativeSeparator,
  el,
  formatCount,
  formatNumber,
  icon,
  renderCountryLabel,
  setDisabledPreservingFocus,
  setFieldError,
  transferFocusIfContained,
} from "../dom";
import {
  dailyChallengeBannerLoader,
  importedPresetBannerLoader,
  soloCareerStripLoader,
} from "../lazyModules";
import type { PwaInstallMode } from "../pwaInstall";

export interface ResumeSessionInfo {
  roomCode: string;
  nickname: string;
}

export interface ResumeHostSessionInfo {
  roomCode: string;
  phase: RoundPhase;
  round: number;
  roundsCount: number;
  playerCount: number;
}

export interface HomeJoinOptions {
  asSpectator?: boolean;
}

export interface HomeJoinStatusOptions {
  canSpectate?: boolean;
  spectatorCount?: number;
}

export interface HomeDailyInProgressInfo {
  round: number;
  roundsCount: number;
  score: number;
  completedOutcomes: readonly DailyRoundOutcome[];
  roundRemainingMs: number;
}

export interface HomeSoloCheckpointInfo {
  round: number;
  roundsCount: number;
  score: number;
  roundRemainingMs: number;
}

export interface HomeDailyChallengeState {
  country?: CountryCode;
  dateKey: string;
  puzzleNumber: number;
  currentStreak: number;
  bestStreak: number;
  todayResult: DailyChallengeResult | null;
  inProgress?: HomeDailyInProgressInfo | null;
}

export interface HomeScreenCallbacks {
  onSoloQuickPlay: (nickname?: string) => void;
  onResumeSoloCheckpoint?: () => void;
  onDiscardSoloCheckpoint?: () => void;
  onStartDailyChallenge?: () => void;
  onResumeDailyChallenge?: () => void;
  onDiscardDailyCheckpoint?: () => void;
  onAcceptDailyChallenge?: (challenge: DailyChallengeDeepLink) => void;
  onDismissDailyChallenge?: () => void;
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
}

export type HomeJoinErrorField = "room" | "nick" | "form" | null;

export interface HomeScreenState {
  initialRoomCode: string;
  initialNickname: string;
  initialAvatar?: PlayerAvatar;
  isDeepLinked: boolean;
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
  pendingRulePreset?: RulePresetDeepLink | null;
  pendingRulePresetSaved?: boolean;
  dbCount?: number;
  selectedCountry?: GameCountry;
  isOffline?: boolean;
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
  setInstallMode: (mode: PwaInstallMode) => void;
  clearResumeSession: () => void;
  clearDeepLink: (options?: { preserveRoomCode?: boolean }) => void;
  focusPrimaryInput: () => void;
  dispose?: () => void;
}

interface ResumeBannerOptions {
  bannerId: string;
  heading: string;
  body: ReadonlyArray<Node | string>;
  cardAccentClass: string;
  iconBadgeAccentClass: string;
  headingAccentClass: string;
  iconEl: SVGElement;
  actionId: string;
  actionLabel: string;
  actionAccentClass: string;
  onAction: () => void;
  dismissId: string;
  dismissAriaLabel: string;
  onDismiss: () => void;
}

function createResumeBanner(options: ResumeBannerOptions): {
  banner: HTMLElement;
  actionBtn: HTMLButtonElement;
} {
  const actionBtn = el(
    "button",
    {
      id: options.actionId,
      className: `flex-1 min-h-[46px] rounded-2xl ${options.actionAccentClass} disabled:opacity-60 text-slate-950 font-black text-sm sm:text-base px-4 inline-flex items-center justify-center gap-2 shadow-lg transition`,
      attrs: { type: "button" },
      on: {
        click: options.onAction,
      },
    },
    icon(RotateCcw, "w-4 h-4 shrink-0"),
    el("span", { text: options.actionLabel }),
  );

  const dismissBtn = el(
    "button",
    {
      id: options.dismissId,
      className:
        "min-h-[46px] min-w-[46px] px-3 rounded-2xl bg-slate-900/75 hover:bg-slate-800 border border-slate-700/80 text-slate-300 hover:text-white text-xs font-bold inline-flex items-center justify-center gap-1 transition shrink-0",
      attrs: { type: "button", "aria-label": options.dismissAriaLabel },
      on: {
        click: options.onDismiss,
      },
    },
    icon(X, "w-4 h-4 shrink-0"),
    el("span", { text: t("home.dismiss") }),
  );

  const banner = el(
    "section",
    {
      id: options.bannerId,
      className: `glass-card-highlight rounded-3xl p-4 sm:p-5 border ${options.cardAccentClass} space-y-3`,
      attrs: { "aria-label": options.heading },
    },
    el(
      "div",
      { className: "flex items-start gap-2.5" },
      el(
        "span",
        {
          className: `w-9 h-9 rounded-xl ${options.iconBadgeAccentClass} border flex items-center justify-center shrink-0 mt-0.5`,
          attrs: { "aria-hidden": "true" },
        },
        options.iconEl,
      ),
      el(
        "div",
        { className: "min-w-0 flex-1 space-y-0.5" },
        el("h2", {
          className: `text-base font-black ${options.headingAccentClass}`,
          text: options.heading,
        }),
        el(
          "p",
          {
            className: "text-sm font-semibold text-slate-100 leading-relaxed break-words",
          },
          ...options.body,
        ),
      ),
    ),
    el("div", { className: "flex items-center gap-2" }, actionBtn, dismissBtn),
  );

  return { banner, actionBtn };
}

export function createHomeScreen(
  initial: HomeScreenState,
  callbacks: HomeScreenCallbacks,
): HomeScreenView {
  let deepLinked = initial.isDeepLinked && Boolean(initial.initialRoomCode);

  const sanitizedInitialCode = sanitizeRoomCode(initial.initialRoomCode);

  const joinHeading = deepLinked
    ? el(
        "h2",
        { className: "text-lg sm:text-xl font-black text-white" },
        t("home.joinRoomDeepLinkPrefix"),
        el("bdi", { text: sanitizedInitialCode }),
      )
    : el("h2", {
        className: "text-lg sm:text-xl font-black text-white",
        text: t("home.joinRoomHeading"),
      });

  const homeSpectatorCountText = el("span", { text: "" });
  const homeSpectatorPill = el(
    "span",
    {
      id: "home-spectator-pill",
      className:
        "inline-flex items-center gap-1 rounded-full border border-cyan-400/35 bg-gradient-to-r from-indigo-500/25 to-cyan-500/20 px-2.5 py-0.5 text-[11px] font-bold text-cyan-200",
      attrs: { hidden: true },
    },
    icon(Eye, "w-3 h-3 text-cyan-300 shrink-0"),
    homeSpectatorCountText,
  );

  const clearRoomBtn = el("button", {
    className:
      "min-h-[44px] px-3 rounded-xl text-xs font-bold text-amber-300 hover:text-amber-200 hover:bg-amber-400/10 transition",
    text: t("home.changeRoom"),
    attrs: { type: "button", hidden: !deepLinked },
  });

  const roomInput = el("input", {
    id: "inp-room",
    className:
      "namesis-input w-full min-h-[48px] rounded-2xl bg-slate-950/75 focus:border-amber-400 px-4 text-center text-xl font-black tracking-[0.22em] text-white placeholder:tracking-normal placeholder:font-medium transition",
    attrs: {
      type: "text",
      name: "roomCode",
      dir: sanitizedInitialCode ? "ltr" : getLocaleDir(),
      inputmode: "text",
      autocomplete: "off",
      autocorrect: "off",
      autocapitalize: "characters",
      enterkeyhint: "go",
      spellcheck: "false",
      maxlength: "6",
      placeholder: t("home.roomCodePlaceholder"),
      value: sanitizedInitialCode,
    },
  });

  const syncRoomInputDir = (): void => {
    roomInput.dir = roomInput.value.length > 0 ? "ltr" : getLocaleDir();
  };

  let activeErrorField: HomeJoinErrorField = null;
  let activeCanSpectate = false;

  const isRoomFieldVisible = (): boolean =>
    !roomFieldWrapper.hidden && !roomFieldWrapper.classList.contains("hidden");

  const syncRetryJoinBtnVisibility = (): void => {
    retryJoinBtn.hidden = activeCanSpectate || sanitizeRoomCode(roomInput.value).length === 0;
  };

  const resetErrorBannerUi = (): void => {
    activeErrorField = null;
    activeCanSpectate = false;
    errorMessageEl.textContent = "";
    recoveryActionsBar.hidden = true;
    if (recoveryActionsBar.parentElement === errorBanner) {
      recoveryActionsBar.remove();
    }
    clearRoomBtn.hidden = !deepLinked;
    errorBannerView.setVisible(false);
    homeSpectatorPill.hidden = true;
    spectateSecondaryBtn.hidden = false;
    syncOnlineControlsState();
  };

  const clearErrorBanner = (): void => {
    resetErrorBannerUi();
    setFieldError(roomInput, "home-error-banner", false);
    setFieldError(nickInput, "home-error-banner", false);
  };

  const clearFieldErrorOnEdit = (field: "room" | "nick"): void => {
    if (field === "room" && activeCanSpectate) {
      clearErrorBanner();
      return;
    }
    if (activeErrorField !== field) return;
    resetErrorBannerUi();
    setFieldError(field === "room" ? roomInput : nickInput, "home-error-banner", false);
  };

  const syncRoomInputUi = (): void => {
    syncRoomInputDir();
    clearFieldErrorOnEdit("room");
    syncRetryJoinBtnVisibility();
  };

  roomInput.addEventListener("input", () => {
    const clean = sanitizeRoomCode(roomInput.value);
    if (roomInput.value !== clean) {
      roomInput.value = clean;
    }
    syncRoomInputUi();
  });

  const isUnparseableRoomPaste = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (
      /(?:https?:\/\/|\bwww\.|^[a-zA-Z][a-zA-Z\d+\-.]*:|[a-zA-Z][a-zA-Z\d+\-.]*:\/\/)/i.test(
        trimmed,
      )
    ) {
      return true;
    }
    if (/[/?]/.test(trimmed)) {
      return true;
    }
    return /\s/.test(trimmed);
  };

  roomInput.addEventListener("paste", (event) => {
    const pasted = event.clipboardData?.getData("text/plain");
    if (!pasted) return;
    event.preventDefault();

    const extracted = extractRoomCodeFromUrl(pasted);
    let nextValue: string;
    if (extracted !== null) {
      nextValue = extracted;
    } else if (isUnparseableRoomPaste(pasted)) {
      updateJoinStatus(false, t("home.pasteNoRoomCode"), "room");
      return;
    } else {
      const start = roomInput.selectionStart ?? roomInput.value.length;
      const end = roomInput.selectionEnd ?? roomInput.value.length;
      const merged = `${roomInput.value.slice(0, start)}${pasted}${roomInput.value.slice(end)}`;
      nextValue = sanitizeRoomCode(merged);
    }

    roomInput.value = nextValue;
    syncRoomInputUi();
  });

  const roomFieldWrapper = el(
    "div",
    { className: deepLinked ? "hidden" : "space-y-1.5" },
    el("label", {
      className: "block text-sm font-semibold text-slate-200",
      text: t("home.roomCodeLabel"),
      attrs: { for: "inp-room" },
    }),
    roomInput,
  );

  const clearDeepLink = (options?: { preserveRoomCode?: boolean }): void => {
    if (!deepLinked) return;
    deepLinked = false;
    if (!options?.preserveRoomCode) {
      roomInput.value = "";
    }
    syncRoomInputDir();
    joinHeading.textContent = t("home.joinRoomHeading");
    clearRoomBtn.hidden = true;
    roomFieldWrapper.className = "space-y-1.5";
  };

  const clearDeepLinkAndEditRoom = (): void => {
    deepLinked = false;
    roomInput.value = "";
    syncRoomInputDir();
    joinHeading.textContent = t("home.joinRoomHeading");
    clearRoomBtn.hidden = true;
    roomFieldWrapper.className = "space-y-1.5";
    clearErrorBanner();
    callbacks.onClearDeepLink();
    roomInput.focus();
  };

  clearRoomBtn.addEventListener("click", clearDeepLinkAndEditRoom);

  const nickInput = el("input", {
    id: "inp-nick",
    className:
      "namesis-input flex-1 min-w-0 min-h-[48px] rounded-2xl bg-slate-950/75 focus:border-amber-400 px-4 text-base font-bold text-white placeholder:text-slate-400 transition",
    attrs: {
      type: "text",
      name: "nickname",
      lang: getLocale(),
      autocomplete: "nickname",
      enterkeyhint: "go",
      maxlength: "18",
      placeholder: t("home.nicknamePlaceholder"),
      value: initial.initialNickname,
    },
  });

  nickInput.addEventListener("input", () => {
    clearFieldErrorOnEdit("nick");
    const trimmed = nickInput.value.trim().slice(0, 18);
    if (trimmed.length > 0) {
      callbacks.onNicknameChange?.(trimmed);
    }
  });

  const randomNickBtn = el(
    "button",
    {
      id: "btn-home-nick-random",
      className:
        "min-h-[48px] min-w-[48px] rounded-2xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-amber-200 inline-flex items-center justify-center shrink-0 active:scale-95 transition",
      attrs: {
        type: "button",
        "aria-label": t("home.randomNickname"),
        title: t("home.randomNickname"),
      },
      on: {
        click: () => {
          const nextNick = generateFriendlyNickname(getLocale(), {
            exclude: nickInput.value.trim(),
          });
          nickInput.value = nextNick;
          clearFieldErrorOnEdit("nick");
          callbacks.onNicknameChange?.(nextNick);
          announcePolite(t("home.randomNicknameSr", { nickname: nextNick }));
        },
      },
    },
    icon(Sparkles, "w-5 h-5"),
  );

  const avatarControls = createAvatarControlGroup({
    previewId: "home-avatar-preview",
    toggleId: "btn-home-avatar-toggle",
    randomId: "btn-home-avatar-random",
    pickerId: "home-avatar-picker",
    initialValue: initial.initialAvatar
      ? { ...initial.initialAvatar }
      : { ...DEFAULT_PLAYER_AVATAR },
    compact: true,
    toggleBorderClass: "border-slate-600/70",
    onChange: (next) => {
      callbacks.onAvatarChange?.(next);
    },
    onError: (message) => {
      callbacks.onNotify?.(message);
    },
  });

  const submitJoin = (asSpectator = false): void => {
    const cleanCode = sanitizeRoomCode(roomInput.value);
    roomInput.value = cleanCode;
    syncRoomInputDir();
    if (asSpectator) {
      callbacks.onJoinRoom(cleanCode, nickInput.value.trim(), avatarControls.getValue(), {
        asSpectator: true,
      });
    } else {
      callbacks.onJoinRoom(cleanCode, nickInput.value.trim(), avatarControls.getValue());
    }
  };

  const errorMessageEl = el("p", {
    id: "home-error-text",
    className: "leading-relaxed",
  });

  const joinSpectatorBannerBtn = el(
    "button",
    {
      id: "btn-home-join-spectator",
      className:
        "w-full min-h-[44px] rounded-xl bg-gradient-to-r from-indigo-600 to-cyan-700 hover:from-indigo-700 hover:to-cyan-800 disabled:opacity-50 disabled:cursor-not-allowed text-white font-black text-sm px-4 inline-flex items-center justify-center gap-2 shadow-lg shadow-cyan-950/40 transition",
      attrs: { type: "button", hidden: true },
      on: {
        click: () => {
          submitJoin(true);
        },
      },
    },
    icon(Eye, "w-4 h-4 shrink-0"),
    el("span", { text: t("home.spectateBtn") }),
  );

  const retryJoinBtn = createRecoveryActionButton({
    id: "btn-home-retry-join",
    label: t("home.retryBtn"),
    variant: "danger",
    shape: "pill",
    size: "sm",
    iconNode: RotateCcw,
    iconClassName: "w-3.5 h-3.5 shrink-0",
    onClick: () => {
      submitJoin(false);
    },
  });

  const changeCodeBtn = createRecoveryActionButton({
    id: "btn-home-change-code",
    label: t("home.tryOtherCodeBtn"),
    variant: "neutral",
    shape: "pill",
    size: "sm",
    iconNode: SquarePen,
    iconClassName: "w-3.5 h-3.5 shrink-0",
    onClick: clearDeepLinkAndEditRoom,
  });

  const createRoomFromErrorBtn = createRecoveryActionButton({
    id: "btn-home-create-from-error",
    label: t("home.openNewRoomBtn"),
    variant: "amber",
    shape: "pill",
    size: "sm",
    iconNode: Crown,
    iconClassName: "w-3.5 h-3.5 shrink-0",
    onClick: () => {
      callbacks.onCreateHostRoom();
    },
  });

  const defaultChangeCodeClass = changeCodeBtn.className;
  const defaultCreateRoomClass = createRoomFromErrorBtn.className;

  const recoverySecondaryRow = el(
    "div",
    { className: "flex flex-wrap items-center gap-2 w-full" },
    retryJoinBtn,
    changeCodeBtn,
    createRoomFromErrorBtn,
  );

  const recoveryActionsBar = el(
    "div",
    {
      id: "home-error-recovery-actions",
      className: "flex flex-col gap-2.5",
      attrs: { hidden: true },
    },
    joinSpectatorBannerBtn,
    recoverySecondaryRow,
  );

  const errorBannerView = createRecoveryBanner({
    id: "home-error-banner",
    tag: "div",
    className:
      "rounded-2xl border border-rose-400/45 bg-rose-500/15 px-3.5 py-3 text-sm font-semibold text-rose-200 space-y-2.5",
    hidden: true,
    politeness: "assertive",
    children: [errorMessageEl],
  });
  const errorBanner = errorBannerView.element;

  const joinBtnLabel = el("span", { text: t("home.joinBtn") });
  const joinBtnIcon = el(
    "span",
    { className: "inline-flex" },
    icon(LogIn, "w-5 h-5 rtl:scale-x-[-1]"),
  );
  const joinBtnSpinner = el(
    "span",
    { className: "inline-flex", attrs: { hidden: true } },
    icon(LoaderCircle, "w-5 h-5 animate-spin"),
  );

  const joinBtn = el(
    "button",
    {
      id: "btn-join-room",
      className:
        "w-full min-h-[52px] rounded-2xl btn-action-indigo disabled:opacity-45 disabled:cursor-not-allowed text-white font-black text-base px-5 inline-flex items-center justify-center gap-2 shadow-lg shadow-indigo-950/50 transition",
      attrs: { type: "submit" },
    },
    joinBtnIcon,
    joinBtnSpinner,
    joinBtnLabel,
  );

  const spectateSecondaryBtn = el(
    "button",
    {
      id: "btn-join-spectator",
      className:
        "w-full min-h-[44px] rounded-2xl bg-cyan-500/10 hover:bg-cyan-500/20 disabled:opacity-45 disabled:cursor-not-allowed border border-cyan-400/35 text-cyan-200 font-bold text-sm px-4 inline-flex items-center justify-center gap-2 transition",
      attrs: { type: "button" },
      on: {
        click: () => {
          submitJoin(true);
        },
      },
    },
    icon(Eye, "w-4 h-4 text-cyan-300 shrink-0"),
    el("span", { text: t("home.spectateBtn") }),
  );

  const createOfflineNotice = (id: string, kind: "join" | "party", text: string): HTMLElement =>
    el(
      "div",
      {
        id,
        className:
          "rounded-2xl border border-amber-400/40 bg-amber-500/12 px-3.5 py-2.5 text-xs sm:text-sm font-semibold text-amber-200 flex items-start gap-2 leading-relaxed",
        attrs: { hidden: true },
        dataset: { homeOfflineNotice: kind },
      },
      icon(WifiOff, "w-4 h-4 text-amber-300 shrink-0 mt-0.5"),
      el("span", { text }),
    );

  const joinOfflineNotice = createOfflineNotice("home-join-offline-notice", "join", t("offJ"));

  const joinForm = el(
    "form",
    {
      className: "flex flex-col gap-3.5",
      attrs: { novalidate: true },
      on: {
        submit: (ev) => {
          ev.preventDefault();
          submitJoin(false);
        },
      },
    },
    joinOfflineNotice,
    roomFieldWrapper,
    el(
      "div",
      { className: "space-y-1.5" },
      el(
        "label",
        {
          className: "block text-sm font-semibold text-slate-200",
          attrs: { for: "inp-nick" },
        },
        t("home.nicknameLabel"),
        el("span", {
          className: "text-xs font-normal text-slate-400",
          text: t("home.nicknameHint"),
        }),
      ),
      el(
        "div",
        { className: "flex items-center gap-2" },
        avatarControls.toggleBtn,
        nickInput,
        randomNickBtn,
        avatarControls.randomBtn,
      ),
      avatarControls.picker,
    ),
    errorBanner,
    el("div", { className: "flex flex-col gap-2" }, joinBtn, spectateSecondaryBtn),
  );

  const joinCard = el(
    "section",
    { className: "glass-card rounded-3xl p-5 sm:p-6 flex flex-col gap-4" },
    el(
      "div",
      { className: "flex items-center justify-between gap-2" },
      el(
        "div",
        { className: "flex items-center gap-2.5 min-w-0" },
        el(
          "span",
          {
            className:
              "w-9 h-9 rounded-xl bg-indigo-500/20 border border-indigo-400/35 text-indigo-300 flex items-center justify-center shrink-0",
          },
          icon(Users, "w-5 h-5"),
        ),
        el(
          "div",
          { className: "flex flex-wrap items-center gap-2 min-w-0" },
          joinHeading,
          homeSpectatorPill,
        ),
      ),
      clearRoomBtn,
    ),
    joinForm,
  );

  // Solo Quick Play & Create Room Card
  const soloBtn = el(
    "button",
    {
      id: "btn-solo-quick-play",
      className:
        "w-full min-h-[56px] rounded-2xl btn-primary-glow text-white font-black text-base sm:text-lg px-5 inline-flex items-center justify-center gap-2.5",
      attrs: { type: "button" },
      on: {
        click: () => {
          const trimmedNick = nickInput.value.trim().slice(0, 18);
          callbacks.onSoloQuickPlay(trimmedNick || undefined);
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
      on: { click: () => callbacks.onCreateHostRoom() },
    },
    icon(Crown, "w-5 h-5 text-amber-300"),
    el("span", { text: t("home.createRoomBtn") }),
  );

  const partyOfflineNotice = createOfflineNotice("home-party-offline-notice", "party", t("offP"));

  let activeCountry: GameCountry = resolveGameCountry(initial.selectedCountry);
  let soloStatsStrip: HTMLElement | null = null;
  if (initial.soloCareerStats && initial.soloCareerStats.gamesPlayed >= 1) {
    const careerStats = initial.soloCareerStats;
    const stripOpts = { id: "home-solo-stats-strip", country: activeCountry };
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

  const soloCheckpointInfo = !deepLinked ? (initial.soloCheckpoint ?? null) : null;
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
                  callbacks.onResumeSoloCheckpoint?.();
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
                  transferFocusIfContained(soloResumeStrip, soloBtn, roomInput, nickInput);
                  callbacks.onDiscardSoloCheckpoint?.();
                },
              },
            },
            el("span", { text: t("home.soloDiscardBtn") }),
          ),
        ),
      )
    : null;

  const startCard = el(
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

  // Hero Header & Country Selector
  const ilDbCount = initial.dbCount ?? NAMES_DB_COUNT;

  const getBadgeText = (country: GameCountry): string => {
    const count = formatNumber(country === "IL" ? ilDbCount : US_NAMES_DB_COUNT);
    return country === "US"
      ? t("country.us.homeBadge", { count })
      : t("country.il.homeBadge", { count });
  };

  const getTaglineText = (country: GameCountry): string =>
    country === "US" ? t("country.us.homeTagline") : t("country.il.homeTagline");

  const getCountryShortText = (country: GameCountry): string =>
    country === "US" ? t("country.us.short") : t("country.il.short");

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
      const flag = code === "US" ? "🇺🇸" : "🇮🇱";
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
              if (activeCountry === code) return;
              activeCountry = code;
              syncHomeCountryUi();
              callbacks.onCountryChange?.(code);
              announcePolite(
                t("country.selectedAnnouncement", { country: getCountryShortText(code) }),
              );
            },
          },
        },
        renderCountryLabel({ flag, shortLabel: getCountryShortText(code) }),
      );
      countryButtons.set(code, btn);
      return btn;
    }),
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
    el("div", { className: "flex justify-center pt-0.5" }, countrySelector),
  );

  // Resume Hosted Room Banner (shown when a valid saved host session exists and no ?room= deep-link is active)
  let resumeHostBtn: HTMLButtonElement | null = null;
  let resumeHostBanner: HTMLElement | null = null;
  let resumeBtn: HTMLButtonElement | null = null;
  let resumeBanner: HTMLElement | null = null;

  const activeHostResume =
    !deepLinked && initial.resumeHostSession
      ? {
          ...initial.resumeHostSession,
          roomCode: sanitizeRoomCode(initial.resumeHostSession.roomCode),
        }
      : null;

  if (activeHostResume?.roomCode) {
    const phaseLabel =
      activeHostResume.phase === "lobby"
        ? t("home.phaseLobby")
        : activeHostResume.phase === "results"
          ? t("home.phaseResults", {
              round: activeHostResume.round,
              roundsCount: activeHostResume.roundsCount,
            })
          : activeHostResume.phase === "podium"
            ? t("home.phasePodium")
            : t("home.phaseRound", {
                round: activeHostResume.round,
                roundsCount: activeHostResume.roundsCount,
              });
    const hostResumeBody: Array<string | Node> = [
      t("home.resumeHostRoomPrefix"),
      el("bdi", {
        attrs: { dir: "ltr" },
        text: activeHostResume.roomCode,
      }),
      " (",
      phaseLabel,
    ];
    if (activeHostResume.playerCount > 0) {
      hostResumeBody.push(
        " ",
        decorativeSeparator(""),
        " ",
        formatCount(activeHostResume.playerCount, t("count.player.one"), t("count.player.other")),
      );
    }
    hostResumeBody.push(t("home.resumeHostBodySuffix"));

    const hostResume = createResumeBanner({
      bannerId: "resume-host-session-banner",
      heading: t("home.resumeHostHeading"),
      body: hostResumeBody,
      cardAccentClass: "border-emerald-400/50 bg-emerald-500/10",
      iconBadgeAccentClass: "bg-emerald-400/20 border-emerald-400/45 text-emerald-300",
      headingAccentClass: "text-emerald-200",
      iconEl: icon(Crown, "w-4 h-4"),
      actionId: "btn-resume-host-session",
      actionLabel: t("home.resumeHostAction"),
      actionAccentClass: "bg-emerald-400 hover:bg-emerald-300 shadow-emerald-950/40",
      onAction: () => {
        callbacks.onResumeHostSession?.();
      },
      dismissId: "btn-dismiss-resume-host",
      dismissAriaLabel: t("home.resumeHostDismissAria"),
      onDismiss: () => {
        transferFocusIfContained(resumeHostBanner, resumeBtn, soloBtn, roomInput, nickInput);
        resumeHostBanner?.remove();
        resumeHostBanner = null;
        resumeHostBtn = null;
        callbacks.onDismissResumeHostSession?.();
      },
    });
    resumeHostBanner = hostResume.banner;
    resumeHostBtn = hostResume.actionBtn;
  }

  // Resume Active Game Banner (shown when returning to Home with a saved session and no ?room= deep-link)
  const activeResume =
    !deepLinked && initial.resumeSession
      ? {
          roomCode: sanitizeRoomCode(initial.resumeSession.roomCode),
          nickname: initial.resumeSession.nickname.trim(),
        }
      : null;

  if (activeResume?.roomCode && activeResume.nickname) {
    const playerResume = createResumeBanner({
      bannerId: "resume-session-banner",
      heading: t("home.resumePlayerHeading"),
      body: [
        t("home.resumePlayerPrefix"),
        el("bdi", { text: activeResume.roomCode }),
        t("home.resumePlayerMid"),
        el("bdi", { text: activeResume.nickname }),
      ],
      cardAccentClass: "border-amber-400/50 bg-amber-500/10",
      iconBadgeAccentClass: "bg-amber-400/20 border-amber-400/45 text-amber-300",
      headingAccentClass: "text-amber-200",
      iconEl: icon(RotateCcw, "w-4 h-4"),
      actionId: "btn-resume-session",
      actionLabel: t("home.resumePlayerAction"),
      actionAccentClass: "bg-amber-400 hover:bg-amber-300 shadow-amber-950/40",
      onAction: () => {
        if (callbacks.onResumeSession) {
          callbacks.onResumeSession(activeResume.roomCode, activeResume.nickname);
        } else {
          callbacks.onJoinRoom(activeResume.roomCode, activeResume.nickname);
        }
      },
      dismissId: "btn-dismiss-resume",
      dismissAriaLabel: t("home.resumePlayerDismissAria"),
      onDismiss: () => {
        transferFocusIfContained(resumeBanner, resumeHostBtn, soloBtn, roomInput, nickInput);
        resumeBanner?.remove();
        resumeBanner = null;
        resumeBtn = null;
        callbacks.onDismissResumeSession?.();
      },
    });
    resumeBanner = playerResume.banner;
    resumeBtn = playerResume.actionBtn;
  }

  let importedPresetBanner: HTMLElement | null = null;
  const pendingPreset = !deepLinked ? (initial.pendingRulePreset ?? null) : null;
  const cachedPresetBannerMod = pendingPreset ? importedPresetBannerLoader.get() : null;
  if (pendingPreset && cachedPresetBannerMod) {
    importedPresetBanner = cachedPresetBannerMod.createImportedPresetBanner({
      preset: pendingPreset,
      alreadySaved: Boolean(initial.pendingRulePresetSaved),
      onHost: (preset: RulePresetDeepLink) => {
        callbacks.onHostImportedPreset?.(preset);
      },
      onSaveResult: callbacks.onImportedPresetSaveResult,
      onDismiss: (bannerEl: HTMLElement) => {
        transferFocusIfContained(bannerEl, createHostBtn, soloBtn, roomInput, nickInput);
        callbacks.onDismissImportedPreset?.();
      },
    });
  }

  let dailyRolloverController: DailyRolloverController | null = null;
  let dailyCard: HTMLElement | null = null;
  const dailyState = initial.dailyChallenge ?? null;
  const pendingChallenge = !deepLinked ? (initial.pendingDailyChallenge ?? null) : null;

  if (pendingChallenge) {
    const isChallengeCompleted = Boolean(initial.pendingDailyChallengeCompleted);
    const bannerOptions = {
      challenge: pendingChallenge,
      isCompleted: isChallengeCompleted,
      onAccept: (challenge: DailyChallengeDeepLink) => {
        callbacks.onAcceptDailyChallenge?.(challenge);
      },
      onDismiss: (bannerEl: HTMLElement) => {
        transferFocusIfContained(bannerEl, soloBtn, roomInput, nickInput);
        callbacks.onDismissDailyChallenge?.();
      },
    };
    const cachedBannerMod = dailyChallengeBannerLoader.get();
    const needsDeferredCatalog =
      (getLocale() === "he" && !isDeferredHebrewCatalogLoaded()) ||
      (getLocale() === "en" && !isDeferredEnglishCatalogLoaded());
    if (cachedBannerMod && !needsDeferredCatalog) {
      dailyCard = cachedBannerMod.createDailyChallengeBanner(bannerOptions);
    } else {
      const placeholder = el("section", {
        id: "home-daily-challenge-banner-slot",
        className:
          "glass-card-daily rounded-3xl p-4 sm:p-5 min-h-[168px] border-amber-400/60 shadow-[0_0_25px_rgba(245,158,11,0.14)]",
      });
      dailyCard = placeholder;
      void dailyChallengeBannerLoader
        .load()
        .then((mod) => {
          if (!placeholder.isConnected) return;
          const rendered = mod.createDailyChallengeBanner(bannerOptions);
          dailyCard = rendered;
          placeholder.replaceWith(rendered);
        })
        .catch(() => {
          // benign-catch: non-critical banner chunk failure; keep Home interactive
        });
    }
  } else if (dailyState) {
    const todayResult = dailyState.todayResult;
    const isCompleted = todayResult !== null;
    const inProgress = !isCompleted ? (dailyState.inProgress ?? null) : null;
    const isInProgress = inProgress !== null;
    const streakLabel =
      dailyState.currentStreak === 1
        ? t("home.dailyStreakOne")
        : t("home.dailyStreakMany", { count: formatNumber(dailyState.currentStreak) });

    const streakPill =
      dailyState.currentStreak > 0
        ? el(
            "div",
            {
              id: "home-daily-streak-pill",
              className:
                "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/40 text-amber-300 text-xs font-bold shrink-0",
            },
            icon(Flame, "w-3.5 h-3.5 text-amber-400 shrink-0"),
            el("span", { text: streakLabel }),
          )
        : null;

    const roundProgressBadge = inProgress
      ? el("span", {
          id: "home-daily-round-badge",
          className:
            "inline-flex items-center px-2.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/40 text-amber-300 text-xs font-bold tabular-nums shrink-0",
          text: t("home.dailyRoundBadge", {
            round: inProgress.round,
            total: inProgress.roundsCount,
          }),
        })
      : null;

    const completedBadge = isCompleted
      ? el(
          "span",
          {
            id: "home-daily-completed-badge",
            className:
              "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-400/40 text-emerald-300 text-xs font-bold shrink-0",
          },
          icon(Check, "w-3.5 h-3.5 text-emerald-400 shrink-0"),
          el("span", { text: t("home.dailyCompleted") }),
        )
      : null;

    const OUTCOME_SQUARE_CLASS: Record<DailyRoundOutcome, string> = {
      legendary: "bg-violet-400 shadow-[0_0_8px_rgba(167,139,250,0.45)]",
      very_rare: "bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.45)]",
      rare: "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.45)]",
      familiar: "bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.45)]",
      mainstream: "bg-slate-200 shadow-[0_0_8px_rgba(226,232,240,0.35)]",
      miss: "bg-slate-700 border border-slate-500/60",
    };

    let dailyMiddleContent: HTMLElement;
    if (todayResult) {
      const dailyCountry = dailyState.country ?? DEFAULT_COUNTRY_CODE;
      const countdownEl = el("bdi", {
        id: "home-daily-countdown",
        className: "font-black text-amber-200 tabular-nums",
        attrs: { dir: "ltr" },
        text: formatDailyCountdown(getMsUntilNextDailyReset(undefined, dailyCountry)),
      });

      dailyRolloverController = createDailyRolloverController({
        renderedDateKey: dailyState.dateKey,
        country: dailyCountry,
        onTick: (formatted) => {
          countdownEl.textContent = formatted;
        },
        onRollover: () => {
          callbacks.onDailyRollover?.();
        },
      });

      dailyMiddleContent = el(
        "div",
        {
          className:
            "flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-slate-950/45 border border-amber-400/20 px-3.5 py-2.5",
        },
        el(
          "div",
          { className: "flex items-center gap-2.5" },
          createDailyRarityGrid({
            tag: "span",
            id: "home-daily-grid-preview",
            className: "text-base tracking-wider leading-none",
            rounds: todayResult.rounds,
          }),
          el("span", {
            id: "home-daily-score",
            className: "text-sm font-black text-amber-300 tabular-nums",
            text: t("count.points", { score: formatNumber(todayResult.score) }),
          }),
        ),
        el(
          "div",
          { className: "inline-flex items-center gap-1.5 text-xs text-slate-300" },
          icon(Clock, "w-3.5 h-3.5 text-amber-300 shrink-0"),
          el("span", { text: t("home.dailyNextIn") }),
          countdownEl,
        ),
      );
    } else if (inProgress) {
      const progressSquares = Array.from({ length: inProgress.roundsCount }, (_, idx) => {
        const outcome = inProgress.completedOutcomes[idx];
        return el("span", {
          className: outcome
            ? `w-3 h-3 rounded-[4px] ${OUTCOME_SQUARE_CLASS[outcome]}`
            : "w-3 h-3 rounded-[4px] border border-white/25 bg-white/5",
          dataset: { roundSquareState: outcome ?? "remaining" },
        });
      });

      dailyMiddleContent = el(
        "div",
        {
          id: "home-daily-progress-strip",
          className:
            "flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-slate-950/55 border border-white/10 px-3.5 py-2.5",
        },
        el(
          "div",
          { className: "flex items-center gap-2.5" },
          el(
            "div",
            {
              id: "home-daily-progress-squares",
              className: "flex items-center gap-1.5",
              attrs: {
                role: "img",
                dir: "ltr",
                "aria-label": t("home.dailyProgressAria", {
                  completed: inProgress.completedOutcomes.length,
                  total: inProgress.roundsCount,
                }),
              },
            },
            ...progressSquares,
          ),
          el("span", {
            id: "home-daily-progress-score",
            className: "text-xs sm:text-sm font-black text-amber-300 tabular-nums",
            text: t("count.points", { score: formatNumber(inProgress.score) }),
          }),
        ),
        el(
          "div",
          {
            className:
              "inline-flex items-center gap-1.5 text-xs font-medium text-slate-300 shrink-0",
          },
          icon(Clock, "w-3.5 h-3.5 text-slate-400 shrink-0"),
          el("span", {
            id: "home-daily-paused-label",
            text: t("home.dailyTimerPaused"),
          }),
        ),
      );
    } else {
      dailyMiddleContent = el("p", {
        className: "text-xs sm:text-sm text-slate-300/90 leading-snug text-start",
        text: t("home.dailySubtitle"),
      });
    }

    const dailyCtaBtn = el(
      "button",
      {
        id: "btn-daily-challenge",
        className: isCompleted
          ? "w-full min-h-[48px] rounded-2xl bg-emerald-700 hover:bg-emerald-800 border border-emerald-300/40 text-white font-black text-sm sm:text-base px-5 inline-flex items-center justify-center gap-2 transition"
          : "w-full min-h-[48px] rounded-2xl btn-daily-glow text-slate-950 font-black text-sm sm:text-base px-5 inline-flex items-center justify-center gap-2",
        attrs: { type: "button" },
        dataset: {
          dailyState: isCompleted ? "completed" : isInProgress ? "in_progress" : "unplayed",
        },
        on: {
          click: () => {
            if (isCompleted) {
              callbacks.onViewDailySummary?.();
            } else if (isInProgress) {
              (callbacks.onResumeDailyChallenge ?? callbacks.onStartDailyChallenge)?.();
            } else {
              callbacks.onStartDailyChallenge?.();
            }
          },
        },
      },
      icon(isCompleted ? Share2 : isInProgress ? RotateCcw : Play, "w-4 h-4 shrink-0"),
      el("span", {
        text: isCompleted
          ? t("home.dailySummaryBtn")
          : isInProgress
            ? t("home.dailyResumeBtn")
            : t("home.dailyPlayBtn"),
      }),
    );

    const dailyHubBtn = el(
      "button",
      {
        id: "btn-daily-hub",
        className:
          "w-full min-h-[44px] rounded-2xl bg-slate-900/70 hover:bg-slate-800/85 border border-amber-400/25 hover:border-amber-400/45 text-slate-100 font-bold text-xs sm:text-sm px-4 inline-flex items-center justify-center gap-2 transition",
        attrs: { type: "button" },
        on: {
          click: () => {
            callbacks.onOpenDailyHub?.();
          },
        },
      },
      icon(ChartColumn, "w-4 h-4 text-amber-300 shrink-0"),
      el("span", { text: t("home.dailyArchiveBtn") }),
    );

    const discardDailyBtn = isInProgress
      ? el(
          "button",
          {
            id: "btn-discard-daily-checkpoint",
            className:
              "self-center min-h-[44px] px-3 py-1.5 text-xs font-medium text-slate-300 hover:text-white underline underline-offset-4 decoration-slate-500 hover:decoration-slate-300 transition",
            attrs: { type: "button" },
            on: {
              click: () => {
                transferFocusIfContained(discardDailyBtn, dailyCtaBtn, soloBtn, roomInput);
                callbacks.onDiscardDailyCheckpoint?.();
              },
            },
          },
          el("span", { text: t("home.dailyDiscardBtn") }),
        )
      : null;

    const headerBadges =
      roundProgressBadge || streakPill
        ? el(
            "div",
            { className: "flex items-center gap-1.5 shrink-0" },
            roundProgressBadge,
            streakPill,
          )
        : null;

    dailyCard = el(
      "section",
      {
        id: "home-daily-card",
        className: "glass-card-daily rounded-3xl p-4 sm:p-5 flex flex-col gap-3",
        attrs: { "aria-label": t("home.dailyAria", { number: dailyState.puzzleNumber }) },
        dataset: {
          dailyDateKey: dailyState.dateKey,
          dailyCompleted: String(isCompleted),
          dailyInProgress: String(isInProgress),
        },
      },
      el(
        "div",
        { className: "flex items-center justify-between gap-2 flex-wrap" },
        el(
          "div",
          { className: "flex items-center gap-2.5 min-w-0" },
          el(
            "span",
            {
              className:
                "w-8 h-8 rounded-xl bg-amber-500/15 border border-amber-400/35 text-amber-300 flex items-center justify-center shrink-0",
              attrs: { "aria-hidden": "true" },
            },
            icon(Calendar, "w-4 h-4"),
          ),
          el(
            "h2",
            { className: "text-base sm:text-lg font-black text-white tracking-tight" },
            t("home.dailyHeadingPrefix"),
            el("bdi", { attrs: { dir: "ltr" }, text: `#${dailyState.puzzleNumber}` }),
          ),
          completedBadge,
        ),
        headerBadges,
      ),
      dailyMiddleContent,
      el("div", { className: "flex flex-col gap-2" }, dailyCtaBtn, dailyHubBtn, discardDailyBtn),
    );
  }

  const cardsGrid = el(
    "div",
    { className: "grid grid-cols-1 md:grid-cols-2 gap-5 items-start" },
    deepLinked ? joinCard : startCard,
    deepLinked ? startCard : joinCard,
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
    importedPresetBanner,
    resumeHostBanner,
    resumeBanner,
    deepLinked ? null : dailyCard,
    cardsGrid,
    deepLinked ? dailyCard : null,
    homeInstallBar,
  );

  let currentIsJoining = Boolean(initial.isJoining);
  let isOffline = Boolean(initial.isOffline);

  const setGatedButtonState = (
    button: HTMLButtonElement | null,
    disabled: boolean,
    ariaDisabled: boolean,
  ): void => {
    if (!button) return;
    setDisabledPreservingFocus(button, disabled, soloBtn, roomInput, nickInput);
    if (ariaDisabled) {
      button.setAttribute("aria-disabled", "true");
    } else {
      button.removeAttribute("aria-disabled");
    }
  };

  const syncOnlineControlsState = (): void => {
    setGatedButtonState(
      joinBtn,
      currentIsJoining || activeCanSpectate || isOffline,
      activeCanSpectate || isOffline,
    );
    for (const btn of [
      spectateSecondaryBtn,
      joinSpectatorBannerBtn,
      retryJoinBtn,
      resumeBtn,
      resumeHostBtn,
    ]) {
      setGatedButtonState(btn, currentIsJoining || isOffline, isOffline);
    }
    setGatedButtonState(createHostBtn, isOffline, isOffline);
    setGatedButtonState(createRoomFromErrorBtn, isOffline, isOffline);

    partyOfflineNotice.hidden = !isOffline;
    joinOfflineNotice.hidden = !isOffline;
    main.dataset.offline = String(isOffline);
  };

  const setOffline = (offline: boolean): void => {
    isOffline = offline;
    syncOnlineControlsState();
  };

  const setInstallMode = (mode: PwaInstallMode): void => {
    const visible = mode !== "none";
    if (!visible) {
      transferFocusIfContained(homeInstallBar, soloBtn, roomInput, nickInput);
    }
    homeInstallBar.hidden = !visible;
    homeInstallBtn.dataset.installMode = mode;
    homeInstallBtn.setAttribute(
      "aria-label",
      isIosInstallMode(mode) ? t("pwa.homeBtnIosAria") : t("pwa.homeBtnAria"),
    );
  };

  const updateJoinStatus = (
    isJoining: boolean,
    errorMessage: string,
    errorField: HomeJoinErrorField = null,
    statusOptions: HomeJoinStatusOptions = {},
  ): void => {
    currentIsJoining = isJoining;
    const canSpectate = Boolean(!isJoining && errorMessage && statusOptions.canSpectate);
    const spectatorCount =
      typeof statusOptions.spectatorCount === "number" && statusOptions.spectatorCount > 0
        ? statusOptions.spectatorCount
        : 0;
    activeCanSpectate = canSpectate;

    spectateSecondaryBtn.hidden = canSpectate;
    joinBtnIcon.hidden = isJoining;
    joinBtnSpinner.hidden = !isJoining;
    joinBtnLabel.textContent = isJoining ? t("home.joiningBtn") : t("home.joinBtn");

    if (spectatorCount > 0 && errorMessage) {
      homeSpectatorCountText.textContent = t("nav.specs", { count: spectatorCount });
      homeSpectatorPill.hidden = false;
    } else {
      homeSpectatorPill.hidden = true;
    }

    syncOnlineControlsState();

    errorMessageEl.textContent = errorMessage;
    errorMessageEl.className = canSpectate
      ? "leading-relaxed text-center text-xs sm:text-sm"
      : "leading-relaxed";
    errorBannerView.setVisible(Boolean(errorMessage));
    if (errorMessage) {
      errorBannerView.announce(errorMessage, "assertive");
    }

    const showRecoveryActions = Boolean(errorMessage) && errorField === "form";
    joinSpectatorBannerBtn.hidden = !canSpectate;
    syncRetryJoinBtnVisibility();
    clearRoomBtn.hidden = !deepLinked || showRecoveryActions;
    const spectatorSecondaryClass =
      "flex-1 inline-flex items-center justify-center gap-1.5 min-h-[44px] px-3.5 py-2 rounded-full bg-white/5 border border-white/15 text-slate-200 hover:bg-white/10 transition-colors text-xs font-bold";
    changeCodeBtn.className = canSpectate ? spectatorSecondaryClass : defaultChangeCodeClass;
    createRoomFromErrorBtn.className = canSpectate
      ? spectatorSecondaryClass
      : defaultCreateRoomClass;

    recoveryActionsBar.hidden = !showRecoveryActions;
    if (showRecoveryActions) {
      if (recoveryActionsBar.parentElement !== errorBanner) {
        errorBanner.appendChild(recoveryActionsBar);
      }
    } else if (recoveryActionsBar.parentElement === errorBanner) {
      recoveryActionsBar.remove();
    }

    const nextField: HomeJoinErrorField = !isJoining && errorMessage ? errorField : null;
    activeErrorField = nextField;

    if (nextField === "form" && deepLinked && !canSpectate) {
      roomFieldWrapper.className = "space-y-1.5";
    }

    setFieldError(roomInput, "home-error-banner", nextField === "room");
    setFieldError(nickInput, "home-error-banner", nextField === "nick");

    if (nextField === "room" && isRoomFieldVisible()) {
      roomInput.focus();
    } else if (nextField === "nick") {
      nickInput.focus();
    }
  };

  const clearResumeSession = (): void => {
    if (!resumeBanner) return;
    transferFocusIfContained(resumeBanner, resumeHostBtn, soloBtn, roomInput, nickInput);
    resumeBanner.remove();
    resumeBanner = null;
    resumeBtn = null;
  };

  updateJoinStatus(initial.isJoining, initial.errorMessage, initial.errorField ?? null, {
    canSpectate: initial.canSpectate,
    spectatorCount: initial.spectatorCount,
  });

  return {
    element: main,
    updateJoinStatus,
    setOffline,
    setInstallMode,
    clearResumeSession,
    clearDeepLink,
    focusPrimaryInput: () => {
      if (deepLinked) {
        nickInput.focus();
      }
    },
    dispose: () => {
      avatarControls.dispose();
      dailyRolloverController?.dispose();
      dailyRolloverController = null;
    },
  };
}
