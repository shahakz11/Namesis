/**
 * Shared two-control player identity bar used across Home Join, Solo Lobby,
 * and Multiplayer Host-Also-Plays:
 *
 * 1. Leading 48x48px avatar trigger button (with corner edit badge) that lazily
 *    opens `avatarPicker.ts` via `avatarPickerLoader`.
 * 2. Expanded 48px-tall nickname input with an integrated trailing Lucide
 *    `Dice5` randomizer button (minimum 44x44px touch target) using logical
 *    start/end spacing for RTL Hebrew and LTR English.
 */

import { Dice5 } from "lucide";
import { getLocale, t } from "@/i18n";
import type { PlayerAvatar } from "@/types";
import { announcePolite } from "../announcer";
import { el, icon } from "../dom";
import { runDeferredModule } from "../lazyLoader";
import { friendlyNicknamesLoader } from "../loaders/componentLoaders";
import { createAvatarControlGroup } from "./avatarControlGroup";

interface PlayerIdentityBarAvatarOptions {
  previewId: string;
  toggleId: string;
  pickerId: string;
  initialValue: PlayerAvatar;
  compact?: boolean;
  toggleBorderClass?: string;
  onChange: (next: PlayerAvatar) => void;
  onError?: (message: string) => void;
}

interface PlayerIdentityBarOptions {
  inputId: string;
  inputName?: string;
  placeholder: string;
  initialNickname: string;
  enterKeyHint?: "go" | "done";
  blurOnEnter?: boolean;
  inputClassName?: string;
  randomNickId: string;
  avatar: PlayerIdentityBarAvatarOptions;
  onNicknameInput?: (value: string) => void;
  onNicknameBlur?: () => void;
  onNicknameRolled?: (nickname: string) => void;
}

export interface PlayerIdentityBarView {
  row: HTMLElement;
  input: HTMLInputElement;
  randomNickBtn: HTMLButtonElement;
  avatarToggleBtn: HTMLButtonElement;
  picker: HTMLElement;
  getAvatar: () => PlayerAvatar;
  setAvatar: (next: PlayerAvatar) => void;
  dispose: () => void;
}

const DEFAULT_INPUT_CLASS =
  "namesis-input w-full min-h-[48px] rounded-2xl bg-slate-950/75 focus:border-amber-400 ps-4 pe-12 text-base font-bold text-white placeholder:text-slate-400 transition";

export function createPlayerIdentityBar(options: PlayerIdentityBarOptions): PlayerIdentityBarView {
  const avatarControls = createAvatarControlGroup({
    previewId: options.avatar.previewId,
    toggleId: options.avatar.toggleId,
    pickerId: options.avatar.pickerId,
    initialValue: options.avatar.initialValue,
    compact: options.avatar.compact,
    toggleBorderClass: options.avatar.toggleBorderClass,
    onChange: options.avatar.onChange,
    onError: options.avatar.onError,
  });

  const input = el("input", {
    id: options.inputId,
    className: options.inputClassName ?? DEFAULT_INPUT_CLASS,
    attrs: {
      type: "text",
      ...(options.inputName ? { name: options.inputName } : {}),
      lang: getLocale(),
      autocomplete: "nickname",
      enterkeyhint: options.enterKeyHint ?? "done",
      maxlength: "18",
      placeholder: options.placeholder,
      value: options.initialNickname,
    },
    on: {
      input: () => {
        options.onNicknameInput?.(input.value);
      },
      keydown: (ev) => {
        if (options.blurOnEnter && ev.key === "Enter") {
          ev.preventDefault();
          options.onNicknameBlur?.();
          input.blur();
        }
      },
      blur: () => {
        options.onNicknameBlur?.();
      },
    },
  });

  const randomNickBtn = el(
    "button",
    {
      id: options.randomNickId,
      className:
        "group absolute end-0.5 top-1/2 -translate-y-1/2 min-h-[44px] min-w-[44px] w-11 h-11 rounded-xl inline-flex items-center justify-center text-amber-300 hover:text-amber-200 active:scale-95 transition",
      attrs: {
        type: "button",
        "aria-label": t("home.randomNickname"),
        title: t("home.randomNickname"),
      },
      dataset: { nickRandomize: "true" },
      on: {
        click: () => {
          runDeferredModule(
            friendlyNicknamesLoader,
            ({ generateFriendlyNickname }) => {
              if (!input.isConnected) return;
              const nextNick = generateFriendlyNickname(getLocale(), {
                exclude: input.value.trim(),
              });
              input.value = nextNick;
              options.onNicknameRolled?.(nextNick);
              announcePolite(t("home.randomNicknameSr", { nickname: nextNick }));
            },
            () => {
              // benign-catch: ignore transient chunk load failure for optional random nickname roll
            },
          );
        },
      },
    },
    el(
      "span",
      {
        className:
          "w-8 h-8 rounded-xl bg-amber-500/12 group-hover:bg-amber-500/22 border border-amber-400/30 inline-flex items-center justify-center transition-colors pointer-events-none",
        attrs: { "aria-hidden": "true" },
      },
      icon(Dice5, "w-4 h-4"),
    ),
  );

  const inputWrapper = el(
    "div",
    {
      className: "relative flex-1 min-w-0",
      dataset: { nickInputGroup: "true" },
    },
    input,
    randomNickBtn,
  );

  const row = el(
    "div",
    {
      className: "flex items-center gap-2",
      dataset: { playerIdentityRow: "true" },
    },
    avatarControls.toggleBtn,
    inputWrapper,
  );

  return {
    row,
    input,
    randomNickBtn,
    avatarToggleBtn: avatarControls.toggleBtn,
    picker: avatarControls.picker,
    getAvatar: avatarControls.getValue,
    setAvatar: avatarControls.setValue,
    dispose: avatarControls.dispose,
  };
}
