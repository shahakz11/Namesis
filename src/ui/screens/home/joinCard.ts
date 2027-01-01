/**
 * Home screen Join Existing Room card (`#inp-room`, `#inp-nick`, avatar controls,
 * deep-link recovery actions, spectator join, and joining/error state patching).
 */

import {
  Crown,
  Eye,
  EyeOff,
  LoaderCircle,
  LogIn,
  RotateCcw,
  Sparkles,
  SquarePen,
  Users,
  WifiOff,
} from "lucide";
import { getLocale, getLocaleDir, t } from "@/i18n";
import { generateFriendlyNickname } from "@/i18n/friendlyNicknames";
import { extractRoomCodeFromUrl } from "@/network/url";
import { DEFAULT_PLAYER_AVATAR, type PlayerAvatar, sanitizeRoomCode } from "@/types";
import { announcePolite } from "../../announcer";
import { createAvatarControlGroup } from "../../components/avatarControlGroup";
import { createRecoveryActionButton, createRecoveryBanner } from "../../components/recoveryBanner";
import { el, icon, renderMaskedValue, setDisabledPreservingFocus, setFieldError } from "../../dom";
import type { HomeJoinErrorField } from "../../sessionTypes";

export interface HomeJoinOptions {
  asSpectator?: boolean;
}

export interface HomeJoinStatusOptions {
  canSpectate?: boolean;
  spectatorCount?: number;
}

interface HomeJoinCardOptions {
  initialRoomCode: string;
  initialNickname: string;
  initialAvatar?: PlayerAvatar;
  initialDeepLinked: boolean;
  hideRoomCode?: boolean;
  initialIsJoining: boolean;
  initialIsOffline: boolean;
  getFocusFallbacks: () => ReadonlyArray<HTMLElement | null>;
  onJoinRoom: (
    roomCode: string,
    nickname: string,
    avatar?: PlayerAvatar,
    options?: HomeJoinOptions,
  ) => void;
  onCreateHostRoom: () => void;
  onNicknameChange?: (nickname: string) => void;
  onAvatarChange?: (avatar: PlayerAvatar) => void;
  onNotify?: (message: string) => void;
  onClearDeepLink: () => void;
  onJoiningChange?: (isJoining: boolean) => void;
}

interface HomeJoinCardView {
  element: HTMLElement;
  roomInput: HTMLInputElement;
  nickInput: HTMLInputElement;
  isDeepLinked: () => boolean;
  isJoining: () => boolean;
  getTrimmedNickname: () => string;
  updateJoinStatus: (
    isJoining: boolean,
    errorMessage: string,
    errorField?: HomeJoinErrorField,
    statusOptions?: HomeJoinStatusOptions,
  ) => void;
  setOffline: (offline: boolean) => void;
  clearDeepLink: (options?: { preserveRoomCode?: boolean }) => void;
  focusPrimaryInput: () => void;
  dispose: () => void;
}

function createJoinOfflineNotice(): HTMLElement {
  return el(
    "div",
    {
      id: "home-join-offline-notice",
      className:
        "rounded-2xl border border-amber-400/40 bg-amber-500/12 px-3.5 py-2.5 text-xs sm:text-sm font-semibold text-amber-200 flex items-start gap-2 leading-relaxed",
      attrs: { hidden: true },
      dataset: { homeOfflineNotice: "join" },
    },
    icon(WifiOff, "w-4 h-4 text-amber-300 shrink-0 mt-0.5"),
    el("span", { text: t("offJ") }),
  );
}

export function createHomeJoinCard(options: HomeJoinCardOptions): HomeJoinCardView {
  let deepLinked = options.initialDeepLinked && Boolean(options.initialRoomCode);
  const hideRoomCode = Boolean(options.hideRoomCode);
  let isRoomCodeRevealed = !hideRoomCode;
  let currentIsJoining = Boolean(options.initialIsJoining);
  let isOffline = Boolean(options.initialIsOffline);

  const sanitizedInitialCode = sanitizeRoomCode(options.initialRoomCode);

  const joinHeading = deepLinked
    ? el(
        "h2",
        { className: "text-lg sm:text-xl font-black text-white" },
        t("home.joinRoomDeepLinkPrefix"),
        hideRoomCode
          ? el(
              "bdi",
              {
                className: "tracking-[0.2em] select-none",
                attrs: { dir: "ltr" },
                dataset: { masked: "true" },
              },
              renderMaskedValue("••••", t("home.roomCodeHiddenSr")),
            )
          : el("bdi", { text: sanitizedInitialCode }),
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
    className: hideRoomCode
      ? "namesis-input flex-1 min-w-0 min-h-[48px] rounded-2xl bg-slate-950/75 focus:border-amber-400 px-4 text-center text-xl font-black tracking-[0.22em] text-white placeholder:tracking-normal placeholder:font-medium transition"
      : "namesis-input w-full min-h-[48px] rounded-2xl bg-slate-950/75 focus:border-amber-400 px-4 text-center text-xl font-black tracking-[0.22em] text-white placeholder:tracking-normal placeholder:font-medium transition",
    attrs: {
      type: hideRoomCode ? "password" : "text",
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
    dataset: hideRoomCode ? { masked: "true" } : undefined,
  });

  let roomRevealBtn: HTMLButtonElement | null = null;
  if (hideRoomCode) {
    const syncRoomRevealUi = (): void => {
      roomInput.type = isRoomCodeRevealed ? "text" : "password";
      if (isRoomCodeRevealed) {
        delete roomInput.dataset.masked;
      } else {
        roomInput.dataset.masked = "true";
      }
      if (!roomRevealBtn) return;
      const label = isRoomCodeRevealed ? t("home.hideRoomCode") : t("home.revealRoomCode");
      roomRevealBtn.setAttribute("aria-pressed", String(isRoomCodeRevealed));
      roomRevealBtn.setAttribute("aria-label", label);
      roomRevealBtn.setAttribute("title", label);
      roomRevealBtn.className = isRoomCodeRevealed
        ? "min-h-[48px] min-w-[48px] rounded-2xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/50 text-amber-200 inline-flex items-center justify-center shrink-0 active:scale-95 transition"
        : "min-h-[48px] min-w-[48px] rounded-2xl bg-slate-900/75 hover:bg-slate-800 border border-slate-600/70 text-slate-200 hover:text-white inline-flex items-center justify-center shrink-0 active:scale-95 transition";
      roomRevealBtn.replaceChildren(icon(isRoomCodeRevealed ? EyeOff : Eye, "w-5 h-5"));
    };

    roomRevealBtn = el("button", {
      id: "btn-home-room-reveal",
      attrs: {
        type: "button",
        "aria-controls": "inp-room",
      },
      on: {
        click: () => {
          isRoomCodeRevealed = !isRoomCodeRevealed;
          syncRoomRevealUi();
        },
      },
    });
    syncRoomRevealUi();
  }

  const syncRoomInputDir = (): void => {
    roomInput.dir = roomInput.value.length > 0 ? "ltr" : getLocaleDir();
  };

  let activeErrorField: HomeJoinErrorField = null;
  let activeCanSpectate = false;

  const isRoomFieldVisible = (): boolean =>
    !roomFieldWrapper.hidden && !roomFieldWrapper.classList.contains("hidden");

  const setGatedButtonState = (
    button: HTMLButtonElement | null,
    disabled: boolean,
    ariaDisabled: boolean,
  ): void => {
    if (!button) return;
    setDisabledPreservingFocus(button, disabled, ...options.getFocusFallbacks());
    if (ariaDisabled) {
      button.setAttribute("aria-disabled", "true");
    } else {
      button.removeAttribute("aria-disabled");
    }
  };

  const syncJoinOnlineControls = (): void => {
    setGatedButtonState(
      joinBtn,
      currentIsJoining || activeCanSpectate || isOffline,
      activeCanSpectate || isOffline,
    );
    for (const btn of [spectateSecondaryBtn, joinSpectatorBannerBtn, retryJoinBtn]) {
      setGatedButtonState(btn, currentIsJoining || isOffline, isOffline);
    }
    setGatedButtonState(createRoomFromErrorBtn, isOffline, isOffline);
    joinOfflineNotice.hidden = !isOffline;
  };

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
    syncJoinOnlineControls();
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
    roomRevealBtn
      ? el("div", { className: "flex items-center gap-2" }, roomInput, roomRevealBtn)
      : roomInput,
  );

  const clearDeepLink = (clearOpts?: { preserveRoomCode?: boolean }): void => {
    if (!deepLinked) return;
    deepLinked = false;
    if (!clearOpts?.preserveRoomCode) {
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
    options.onClearDeepLink();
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
      value: options.initialNickname,
    },
  });

  nickInput.addEventListener("input", () => {
    clearFieldErrorOnEdit("nick");
    const trimmed = nickInput.value.trim().slice(0, 18);
    if (trimmed.length > 0) {
      options.onNicknameChange?.(trimmed);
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
          options.onNicknameChange?.(nextNick);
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
    initialValue: options.initialAvatar
      ? { ...options.initialAvatar }
      : { ...DEFAULT_PLAYER_AVATAR },
    compact: true,
    toggleBorderClass: "border-slate-600/70",
    onChange: (next) => {
      options.onAvatarChange?.(next);
    },
    onError: (message) => {
      options.onNotify?.(message);
    },
  });

  const submitJoin = (asSpectator = false): void => {
    const cleanCode = sanitizeRoomCode(roomInput.value);
    roomInput.value = cleanCode;
    syncRoomInputDir();
    if (asSpectator) {
      options.onJoinRoom(cleanCode, nickInput.value.trim(), avatarControls.getValue(), {
        asSpectator: true,
      });
    } else {
      options.onJoinRoom(cleanCode, nickInput.value.trim(), avatarControls.getValue());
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
      options.onCreateHostRoom();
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

  const joinOfflineNotice = createJoinOfflineNotice();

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

  const element = el(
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

    syncJoinOnlineControls();
    options.onJoiningChange?.(isJoining);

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

  return {
    element,
    roomInput,
    nickInput,
    isDeepLinked: () => deepLinked,
    isJoining: () => currentIsJoining,
    getTrimmedNickname: () => nickInput.value.trim().slice(0, 18),
    updateJoinStatus,
    setOffline: (offline: boolean) => {
      isOffline = offline;
      syncJoinOnlineControls();
    },
    clearDeepLink,
    focusPrimaryInput: () => {
      if (deepLinked) {
        nickInput.focus();
      }
    },
    dispose: () => {
      avatarControls.dispose();
    },
  };
}
