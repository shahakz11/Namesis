/**
 * Shared avatar preview toggle button, randomizer button, and lazy-loaded picker
 * drawer slot used on the Home join card and Solo lobby setup card.
 *
 * Kept separate from `avatarPicker.ts` so `avatarPicker` remains in its deferred
 * async chunk and never enters the initial landing bundle graph.
 */

import { getRandomAvatar, type PlayerAvatar } from "@/types";
import { announcePolite } from "../announcer";
import { el } from "../dom";
import { avatarPickerLoader } from "../lazyModules";
import {
  createAvatarBadge,
  describeAvatar,
  formatAvatarTriggerLabel,
  updateAvatarBadge,
} from "./avatarBadge";
import type { AvatarPickerView } from "./avatarPicker";

const AVATAR_TOGGLE_BASE_LABEL = "בחירת אווטאר וצבע מסגרת";
export const AVATAR_PICKER_LOAD_ERROR_MESSAGE =
  "לא הצלחנו לטעון את בוחר האווטארים — בדקו את החיבור ונסו שוב";

export interface AvatarControlGroupOptions {
  previewId: string;
  toggleId: string;
  randomId: string;
  pickerId: string;
  initialValue: PlayerAvatar;
  onChange: (next: PlayerAvatar) => void;
  onError?: (message: string) => void;
  compact?: boolean;
  toggleBorderClass?: string;
}

export interface AvatarControlGroupView {
  toggleBtn: HTMLButtonElement;
  randomBtn: HTMLButtonElement;
  picker: HTMLElement;
  getValue: () => PlayerAvatar;
  setValue: (next: PlayerAvatar) => void;
  dispose: () => void;
}

export function createAvatarControlGroup(
  options: AvatarControlGroupOptions,
): AvatarControlGroupView {
  let current: PlayerAvatar = { ...options.initialValue };
  let isPickerOpen = false;
  let disposed = false;
  let pickerView: AvatarPickerView | null = null;

  const previewBadge = createAvatarBadge({
    id: options.previewId,
    emoji: current.emoji,
    color: current.color,
    size: "md",
  });

  const pickerSlot = el("div", {
    id: options.pickerId,
    attrs: { hidden: true },
  });

  const applyValue = (next: PlayerAvatar): void => {
    current = { ...next };
    updateAvatarBadge(previewBadge, current.emoji, current.color, "md");
    toggleBtn.setAttribute(
      "aria-label",
      formatAvatarTriggerLabel(current, AVATAR_TOGGLE_BASE_LABEL),
    );
    pickerView?.setValue(current);
  };

  const commitValue = (next: PlayerAvatar): void => {
    applyValue(next);
    options.onChange({ ...current });
  };

  const mountPicker = (createPicker: typeof import("./avatarPicker").createAvatarPicker): void => {
    if (!pickerView) {
      pickerView = createPicker({
        value: current,
        compact: options.compact,
        onChange: (next) => {
          commitValue(next);
        },
        onClose: () => {
          setPickerOpen(false);
          toggleBtn.focus();
        },
      });
      pickerSlot.replaceChildren(pickerView.element);
    } else {
      pickerView.setValue(current);
    }
    pickerView.element.hidden = false;
    pickerSlot.hidden = false;
    pickerView.focusSelected();
  };

  const setPickerOpen = (open: boolean): void => {
    isPickerOpen = open;
    toggleBtn.setAttribute("aria-expanded", String(open));
    if (!open) {
      pickerSlot.hidden = true;
      if (pickerView) {
        pickerView.element.hidden = true;
      }
      return;
    }

    const loaded = avatarPickerLoader.get();
    if (loaded) {
      mountPicker(loaded.createAvatarPicker);
      return;
    }

    void avatarPickerLoader
      .load()
      .then((mod) => {
        if (disposed || !isPickerOpen) return;
        mountPicker(mod.createAvatarPicker);
      })
      .catch(() => {
        if (!disposed && isPickerOpen) {
          isPickerOpen = false;
          pickerSlot.hidden = true;
          toggleBtn.setAttribute("aria-expanded", "false");
          if (options.onError) {
            options.onError(AVATAR_PICKER_LOAD_ERROR_MESSAGE);
          } else {
            announcePolite(AVATAR_PICKER_LOAD_ERROR_MESSAGE);
          }
        }
      });
  };

  const toggleBorderClass = options.toggleBorderClass ?? "border-slate-600/70";

  const toggleBtn = el(
    "button",
    {
      id: options.toggleId,
      className: `min-h-[48px] min-w-[48px] rounded-2xl bg-slate-950/75 hover:bg-slate-900 border ${toggleBorderClass} hover:border-indigo-400/60 inline-flex items-center justify-center shrink-0 transition`,
      attrs: {
        type: "button",
        "aria-label": formatAvatarTriggerLabel(current, AVATAR_TOGGLE_BASE_LABEL),
        "aria-expanded": "false",
        "aria-controls": options.pickerId,
        title: "שינוי אווטאר",
      },
      on: {
        click: () => {
          setPickerOpen(!isPickerOpen);
        },
        keydown: (ev) => {
          if (ev.key === "Escape" && isPickerOpen) {
            ev.preventDefault();
            setPickerOpen(false);
          }
        },
      },
    },
    previewBadge,
  );

  const randomBtn = el("button", {
    id: options.randomId,
    className:
      "min-h-[48px] min-w-[48px] rounded-2xl bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-400/35 text-lg inline-flex items-center justify-center shrink-0 transition",
    text: "🎲",
    attrs: {
      type: "button",
      "aria-label": "אווטאר אקראי",
      title: "אווטאר אקראי",
    },
    on: {
      click: () => {
        const next = getRandomAvatar(current);
        commitValue(next);
        announcePolite(`אווטאר אקראי: ${describeAvatar(next)}`);
      },
    },
  });

  return {
    toggleBtn,
    randomBtn,
    picker: pickerSlot,
    getValue: () => ({ ...current }),
    setValue: applyValue,
    dispose: () => {
      disposed = true;
    },
  };
}
