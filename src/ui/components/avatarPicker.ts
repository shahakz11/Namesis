/**
 * Reusable accessible RTL inline avatar picker drawer.
 *
 * Matches the approved dark-glass Lobby Avatar Picker design:
 * - Header row: "בחירת אווטאר" + 44px "אקראי 🎲" pill
 * - 16 curated emojis (44px min touch targets, RTL arrow-key navigation)
 * - 8 high-contrast color-ring swatches (44px min touch targets, RTL arrow-key navigation)
 */

import { getLocaleDir, registerHeCatalog, t } from "@/i18n";
import { deferredHeCatalog } from "@/i18n/deferredHe";
import {
  AVATAR_COLORS,
  AVATAR_EMOJIS,
  type AvatarColor,
  type AvatarEmoji,
  getRandomAvatar,
  type PlayerAvatar,
} from "@/types";
import { announcePolite } from "../announcer";
import { el } from "../dom";
import {
  AVATAR_COLOR_STYLES,
  AVATAR_EMOJI_LABELS,
  describeAvatar,
  formatAvatarTriggerLabel,
  getAvatarColorLabel,
  getAvatarEmojiLabel,
} from "./avatarBadge";

registerHeCatalog(deferredHeCatalog);

export { AVATAR_EMOJI_LABELS, describeAvatar, formatAvatarTriggerLabel };

export interface AvatarPickerOptions {
  id?: string;
  value: PlayerAvatar;
  onChange: (next: PlayerAvatar) => void;
  onClose?: () => void;
  className?: string;
  compact?: boolean;
}

export interface AvatarPickerView {
  element: HTMLElement;
  setValue: (next: PlayerAvatar) => void;
  focusSelected: () => void;
}

const DESKTOP_GRID_MEDIA_QUERY = "(min-width: 640px)";

function resolveGridColumnCount(gridEl: HTMLElement, compact: boolean): number {
  if (compact) {
    return 4;
  }

  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    try {
      const template = window.getComputedStyle(gridEl).gridTemplateColumns.trim();
      if (template && template !== "none" && template !== "auto") {
        const repeatMatch = /^repeat\(\s*(\d+)\s*,/i.exec(template);
        if (repeatMatch) {
          const repeatCount = Number(repeatMatch[1]);
          if (Number.isFinite(repeatCount) && repeatCount > 0) {
            return repeatCount;
          }
        }
        const tracks = template
          .replace(/\([^)]*\)/g, "()")
          .split(/\s+/)
          .filter(Boolean);
        if (tracks.length > 1) {
          return tracks.length;
        }
      }
    } catch {
      // benign-catch: fall through to matchMedia / default fallback
    }
  }

  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    try {
      return window.matchMedia(DESKTOP_GRID_MEDIA_QUERY).matches ? 8 : 4;
    } catch {
      // benign-catch: matchMedia unavailable; fall back to 4 columns
      return 4;
    }
  }

  return 4;
}

function isRtlDirection(node: HTMLElement): boolean {
  if (typeof document !== "undefined") {
    const dir = node.closest("[dir]")?.getAttribute("dir") ?? document.documentElement.dir;
    if (dir === "ltr") return false;
    if (dir === "rtl") return true;
  }
  return getLocaleDir() === "rtl";
}

export function createAvatarPicker(options: AvatarPickerOptions): AvatarPickerView {
  let current: PlayerAvatar = { ...options.value };

  const emojiButtons = new Map<AvatarEmoji, HTMLButtonElement>();
  const colorButtons = new Map<AvatarColor, HTMLButtonElement>();

  const updateVisualSelection = (): void => {
    const activeTone = AVATAR_COLOR_STYLES[current.color] ?? AVATAR_COLOR_STYLES.amber;

    for (const [emoji, btn] of emojiButtons) {
      const selected = emoji === current.emoji;
      btn.setAttribute("aria-checked", String(selected));
      btn.tabIndex = selected ? 0 : -1;
      btn.className = selected
        ? `min-h-[44px] min-w-[44px] rounded-xl bg-[#272d47] flex items-center justify-center text-xl ring-2 ${activeTone.ringClass} transition-all`
        : "min-h-[44px] min-w-[44px] rounded-xl bg-[#1d2236] hover:bg-[#272d47] flex items-center justify-center text-xl transition-all";
    }

    for (const [color, btn] of colorButtons) {
      const selected = color === current.color;
      btn.setAttribute("aria-checked", String(selected));
      btn.tabIndex = selected ? 0 : -1;
      const dot = btn.firstElementChild as HTMLElement | null;
      if (dot) {
        const tone = AVATAR_COLOR_STYLES[color];
        dot.className = selected
          ? `w-6 h-6 rounded-full ${tone.swatchBgClass} ring-2 ring-white ring-offset-2 ring-offset-[#101423] transition-transform scale-110`
          : `w-6 h-6 rounded-full ${tone.swatchBgClass} transition-transform group-hover:scale-110`;
      }
    }
  };

  const commitChange = (next: PlayerAvatar): void => {
    current = { ...next };
    updateVisualSelection();
    options.onChange({ ...current });
  };

  const randomizeBtn = el(
    "button",
    {
      className:
        "min-h-[44px] min-w-[44px] inline-flex items-center justify-center gap-1.5 bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-400/35 text-indigo-100 text-xs font-bold px-3.5 rounded-full transition-colors",
      attrs: {
        type: "button",
        "aria-label": t("aRnA"),
      },
      dataset: { avatarRandomize: "true" },
      on: {
        click: () => {
          const next = getRandomAvatar(current);
          commitChange(next);
          announcePolite(t("aRnN", { avatar: describeAvatar(next) }));
        },
      },
    },
    el("span", { text: t("aRn") }),
    el("span", { text: "🎲", attrs: { "aria-hidden": "true" } }),
  );

  const emojiGrid = el("div", {
    className: options.compact
      ? "grid grid-cols-4 gap-1.5"
      : "grid grid-cols-4 sm:grid-cols-8 gap-1.5",
    attrs: {
      role: "radiogroup",
      "aria-label": t("aEA"),
    },
    dataset: { avatarEmojiGrid: "true" },
  });

  AVATAR_EMOJIS.forEach((emoji, idx) => {
    const btn = el("button", {
      text: emoji,
      attrs: {
        type: "button",
        role: "radio",
        "aria-label": getAvatarEmojiLabel(emoji),
        "aria-checked": String(emoji === current.emoji),
        tabindex: emoji === current.emoji ? 0 : -1,
      },
      dataset: { avatarEmojiOption: emoji },
      on: {
        click: () => {
          commitChange({ ...current, emoji });
        },
        keydown: (ev) => {
          let nextIdx: number | null = null;
          const rtl = isRtlDirection(emojiGrid);
          const stepCols = resolveGridColumnCount(emojiGrid, Boolean(options.compact));
          const len = AVATAR_EMOJIS.length;
          if (ev.key === "ArrowLeft") {
            nextIdx = rtl ? (idx + 1) % len : (idx - 1 + len) % len;
          } else if (ev.key === "ArrowRight") {
            nextIdx = rtl ? (idx - 1 + len) % len : (idx + 1) % len;
          } else if (ev.key === "ArrowDown") {
            nextIdx = (idx + stepCols) % len;
          } else if (ev.key === "ArrowUp") {
            nextIdx = (((idx - stepCols) % len) + len) % len;
          } else if (ev.key === "Home") {
            nextIdx = 0;
          } else if (ev.key === "End") {
            nextIdx = len - 1;
          } else if (ev.key === "Escape") {
            ev.preventDefault();
            options.onClose?.();
            return;
          }

          if (nextIdx !== null) {
            ev.preventDefault();
            const nextEmoji = AVATAR_EMOJIS[nextIdx];
            if (nextEmoji) {
              commitChange({ ...current, emoji: nextEmoji });
              emojiButtons.get(nextEmoji)?.focus();
            }
          }
        },
      },
    });
    emojiButtons.set(emoji, btn);
    emojiGrid.appendChild(btn);
  });

  const colorSwatches = el("div", {
    className: options.compact
      ? "grid grid-cols-4 gap-1.5 justify-items-center"
      : "grid grid-cols-4 sm:grid-cols-8 gap-1 justify-items-center",
    attrs: {
      role: "radiogroup",
      "aria-label": t("aCA"),
    },
    dataset: { avatarColorGroup: "true" },
  });

  AVATAR_COLORS.forEach((color, idx) => {
    const tone = AVATAR_COLOR_STYLES[color];
    const dot = el("span", {
      className: `w-6 h-6 rounded-full ${tone.swatchBgClass}`,
      attrs: { "aria-hidden": "true" },
    });
    const btn = el(
      "button",
      {
        className:
          "group min-h-[44px] min-w-[44px] rounded-full inline-flex items-center justify-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-300 transition",
        attrs: {
          type: "button",
          role: "radio",
          "aria-label": t("aRA", { color: getAvatarColorLabel(color) }),
          "aria-checked": String(color === current.color),
          tabindex: color === current.color ? 0 : -1,
        },
        dataset: { avatarColorOption: color },
        on: {
          click: () => {
            commitChange({ ...current, color });
          },
          keydown: (ev) => {
            let nextIdx: number | null = null;
            const rtl = isRtlDirection(colorSwatches);
            const len = AVATAR_COLORS.length;
            const stepCols = resolveGridColumnCount(colorSwatches, Boolean(options.compact));
            const verticalStep = stepCols < len ? stepCols : 1;
            if (ev.key === "ArrowLeft") {
              nextIdx = rtl ? (idx + 1) % len : (idx - 1 + len) % len;
            } else if (ev.key === "ArrowRight") {
              nextIdx = rtl ? (idx - 1 + len) % len : (idx + 1) % len;
            } else if (ev.key === "ArrowDown") {
              nextIdx = (idx + verticalStep) % len;
            } else if (ev.key === "ArrowUp") {
              nextIdx = (((idx - verticalStep) % len) + len) % len;
            } else if (ev.key === "Home") {
              nextIdx = 0;
            } else if (ev.key === "End") {
              nextIdx = len - 1;
            } else if (ev.key === "Escape") {
              ev.preventDefault();
              options.onClose?.();
              return;
            }

            if (nextIdx !== null) {
              ev.preventDefault();
              const nextColor = AVATAR_COLORS[nextIdx];
              if (nextColor) {
                commitChange({ ...current, color: nextColor });
                colorButtons.get(nextColor)?.focus();
              }
            }
          },
        },
      },
      dot,
    );
    colorButtons.set(color, btn);
    colorSwatches.appendChild(btn);
  });

  const container = el(
    "div",
    {
      id: options.id,
      className: [
        "bg-[#101423]/95 border border-indigo-400/25 rounded-2xl p-3.5 shadow-inner space-y-3",
        options.className ?? "",
      ]
        .filter(Boolean)
        .join(" "),
      dataset: { avatarPickerDrawer: "true" },
      on: {
        keydown: (ev) => {
          if (ev.key === "Escape") {
            ev.preventDefault();
            options.onClose?.();
          }
        },
      },
    },
    el(
      "div",
      { className: "flex items-center justify-between gap-2" },
      el("span", { className: "text-xs font-bold text-slate-200", text: t("aPH") }),
      randomizeBtn,
    ),
    emojiGrid,
    el(
      "div",
      { className: "flex flex-wrap items-center justify-between gap-2 pt-0.5" },
      el("span", {
        className: "text-xs font-semibold text-slate-300",
        text: t("aRH"),
      }),
      colorSwatches,
    ),
  );

  updateVisualSelection();

  return {
    element: container,
    setValue: (next: PlayerAvatar) => {
      current = { ...next };
      updateVisualSelection();
    },
    focusSelected: () => {
      emojiButtons.get(current.emoji)?.focus();
    },
  };
}
