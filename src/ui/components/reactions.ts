/**
 * Ephemeral Emoji Reaction Tray & Floating Burst Overlay.
 *
 * - 6-emoji RTL reaction tray (`🔥`, `😂`, `🤯`, `👏`, `💎`, `💀`) with >= 44px touch targets
 * - Non-blocking (`pointer-events: none`) floating avatar-tagged bubbles along screen edges
 * - Strict concurrent DOM cap of 12 nodes (oldest evicted on overflow)
 * - Automatic static live-chip strip fallback under `prefers-reduced-motion: reduce`
 */

import { registerHeCatalog, type TranslationKey, t } from "@/i18n";
import { deferredHeCatalog } from "@/i18n/deferredHe";
import { type AvatarColor, REACTION_EMOJIS, type ReactionBurst, type ReactionEmoji } from "@/types";
import { announcePolite } from "../announcer";
import { el, isReducedMotion } from "../dom";
import { AVATAR_COLOR_STYLES } from "./avatarBadge";

registerHeCatalog(deferredHeCatalog);

export const MAX_CONCURRENT_REACTION_NODES = 12;
export const REACTION_ANNOUNCE_THROTTLE_MS = 1_500;
const REDUCED_MOTION_MAX_CHIPS = 6;
const REACTION_LIFETIME_MS = 2_800;
const ACTIVE_BUTTON_HIGHLIGHT_MS = 650;

const REACTION_LABEL_KEYS: Readonly<Record<ReactionEmoji, TranslationKey>> = Object.freeze({
  "🔥": "rF",
  "😂": "rL",
  "🤯": "rM",
  "👏": "rC",
  "💎": "rG",
  "💀": "rS",
});

export function getReactionLabel(emoji: ReactionEmoji): string {
  const key = REACTION_LABEL_KEYS[emoji];
  return key ? t(key) : emoji;
}

function createDynamicReactionLabels(): Readonly<Record<ReactionEmoji, string>> {
  const target = {} as Record<ReactionEmoji, string>;
  for (const [emoji, key] of Object.entries(REACTION_LABEL_KEYS) as [
    ReactionEmoji,
    TranslationKey,
  ][]) {
    Object.defineProperty(target, emoji, {
      enumerable: true,
      get: () => t(key),
    });
  }
  return Object.freeze(target);
}

export const REACTION_LABELS: Readonly<Record<ReactionEmoji, string>> =
  createDynamicReactionLabels();

const BUBBLE_BORDER_CLASSES: Readonly<Record<AvatarColor, string>> = Object.freeze({
  amber: "border-amber-400/35",
  orange: "border-orange-400/35",
  pink: "border-pink-400/35",
  violet: "border-violet-400/35",
  indigo: "border-indigo-400/35",
  sky: "border-sky-400/35",
  emerald: "border-emerald-400/35",
  teal: "border-teal-400/35",
});

const EDGE_LANES = [
  { side: "right", offsetPx: 10, startBottomPct: 16 },
  { side: "left", offsetPx: 10, startBottomPct: 22 },
  { side: "right", offsetPx: 18, startBottomPct: 28 },
  { side: "left", offsetPx: 18, startBottomPct: 18 },
  { side: "right", offsetPx: 14, startBottomPct: 24 },
  { side: "left", offsetPx: 14, startBottomPct: 30 },
] as const;

export interface ReactionTrayHandle {
  element: HTMLElement;
  dispose: () => void;
}

export interface ReactionTrayOptions {
  id?: string;
  className?: string;
  hiddenUntilReveal?: boolean;
}

export function createReactionTray(
  onReact: (emoji: ReactionEmoji) => void,
  options: ReactionTrayOptions = {},
): ReactionTrayHandle {
  const buttons = new Map<ReactionEmoji, HTMLButtonElement>();
  let activeEmoji: ReactionEmoji | null = null;
  let activeResetTimer: number | null = null;

  const clearActiveHighlight = (): void => {
    if (activeResetTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(activeResetTimer);
      activeResetTimer = null;
    }
    if (activeEmoji) {
      const prevBtn = buttons.get(activeEmoji);
      if (prevBtn) {
        prevBtn.classList.remove("reaction-tray-btn-active");
        prevBtn.setAttribute("aria-pressed", "false");
      }
      activeEmoji = null;
    }
  };

  const trayButtons = REACTION_EMOJIS.map((emoji) => {
    const label = REACTION_LABELS[emoji];
    const btn = el("button", {
      className:
        "reaction-tray-btn min-w-[44px] min-h-[44px] rounded-full text-xl inline-flex items-center justify-center transition-transform hover:bg-white/10 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/80",
      text: emoji,
      attrs: {
        type: "button",
        "aria-label": label,
        "aria-pressed": "false",
        title: label,
      },
      dataset: {
        reactionEmoji: emoji,
      },
      on: {
        click: () => {
          clearActiveHighlight();
          activeEmoji = emoji;
          btn.classList.add("reaction-tray-btn-active");
          btn.setAttribute("aria-pressed", "true");
          if (typeof window !== "undefined") {
            activeResetTimer = window.setTimeout(() => {
              clearActiveHighlight();
            }, ACTIVE_BUTTON_HIGHLIGHT_MS);
          }
          onReact(emoji);
        },
      },
    });
    buttons.set(emoji, btn);
    return btn;
  });

  const baseClass =
    "glass-card reaction-tray flex w-full items-center justify-between gap-1 rounded-full px-2.5 py-1.5";
  const tray = el(
    "div",
    {
      id: options.id,
      className: [baseClass, options.className].filter(Boolean).join(" "),
      attrs: {
        role: "group",
        "aria-label": t("rA"),
        ...(options.hiddenUntilReveal ? { "aria-hidden": "true" } : {}),
      },
      dataset: {
        reactionTray: "true",
      },
    },
    ...trayButtons,
  );

  return {
    element: tray,
    dispose: () => {
      clearActiveHighlight();
    },
  };
}

interface ActiveReactionEntry {
  node: HTMLElement;
  timer: number | null;
}

export interface ReactionOverlayHandle {
  element: HTMLElement;
  pushBurst: (burst: ReactionBurst) => void;
  clear: () => void;
  dispose: () => void;
}

function buildReactionPillContent(burst: ReactionBurst): HTMLElement[] {
  const tone = AVATAR_COLOR_STYLES[burst.avatarColor] ?? AVATAR_COLOR_STYLES.amber;
  const label = REACTION_LABELS[burst.emoji] ?? burst.emoji;
  return [
    el("span", {
      className: "text-base leading-none shrink-0",
      text: burst.emoji,
      attrs: { "aria-hidden": "true" },
    }),
    el("span", {
      className: "sr-only",
      text: label,
    }),
    el(
      "span",
      {
        className:
          "inline-flex items-center gap-1 rounded-full bg-white/10 pe-2 ps-1 py-0.5 min-w-0",
      },
      el("span", {
        className: [
          "inline-flex h-5 w-5 items-center justify-center rounded-full bg-[#252a40] text-[11px] leading-none shrink-0 ring-1",
          tone.ringClass,
        ].join(" "),
        text: burst.avatarEmoji,
        attrs: { "aria-hidden": "true" },
      }),
      el("bdi", {
        className: "text-[11px] font-semibold text-slate-100 max-w-[84px] truncate",
        text: burst.nickname,
      }),
    ),
  ];
}

export function createReactionOverlay(): ReactionOverlayHandle {
  const activeEntries: ActiveReactionEntry[] = [];
  let laneCursor = 0;
  let lastAnnouncedAt: number | null = null;
  let announceFlushTimer: number | null = null;
  const pendingAnnouncementBursts: ReactionBurst[] = [];

  const formatSingleBurstAnnouncement = (burst: ReactionBurst): string => {
    const label = REACTION_LABELS[burst.emoji] ?? burst.emoji;
    return `${burst.nickname}: ${label}`;
  };

  const flushPendingAnnouncements = (): void => {
    announceFlushTimer = null;
    if (pendingAnnouncementBursts.length === 0) return;
    const queued = pendingAnnouncementBursts.splice(0, pendingAnnouncementBursts.length);
    const lastBurst = queued[queued.length - 1];
    if (!lastBurst) return;
    lastAnnouncedAt = Date.now();
    if (queued.length === 1) {
      announcePolite(formatSingleBurstAnnouncement(lastBurst));
      return;
    }
    announcePolite(
      t("rB", {
        count: queued.length,
        last: formatSingleBurstAnnouncement(lastBurst),
      }),
    );
  };

  const scheduleBurstAnnouncement = (burst: ReactionBurst): void => {
    const now = Date.now();
    const elapsed =
      lastAnnouncedAt === null ? REACTION_ANNOUNCE_THROTTLE_MS : now - lastAnnouncedAt;
    if (elapsed >= REACTION_ANNOUNCE_THROTTLE_MS && pendingAnnouncementBursts.length === 0) {
      lastAnnouncedAt = now;
      announcePolite(formatSingleBurstAnnouncement(burst));
      return;
    }
    pendingAnnouncementBursts.push(burst);
    if (announceFlushTimer === null && typeof window !== "undefined") {
      const remainingMs = Math.max(0, REACTION_ANNOUNCE_THROTTLE_MS - elapsed);
      announceFlushTimer = window.setTimeout(flushPendingAnnouncements, remainingMs);
    }
  };

  const floatingLayer = el("div", {
    className: "reaction-floating-layer pointer-events-none fixed inset-0 z-30 overflow-hidden",
    attrs: { "aria-hidden": "true" },
    dataset: { reactionLayer: "floating" },
  });

  const reducedStrip = el("div", {
    className:
      "reaction-reduced-strip safe-area-bottom-offset pointer-events-none fixed inset-x-0 z-30 mx-auto flex max-w-md flex-wrap items-center justify-center gap-1.5",
    attrs: {
      hidden: true,
    },
    dataset: { reactionMode: "reduced-motion" },
  });

  const root = el(
    "div",
    {
      id: "reaction-overlay",
      className: "reaction-overlay pointer-events-none fixed inset-0 z-30",
      dataset: { reactionOverlay: "true" },
    },
    floatingLayer,
    reducedStrip,
  );

  const removeEntry = (entry: ActiveReactionEntry): void => {
    const idx = activeEntries.indexOf(entry);
    if (idx !== -1) {
      activeEntries.splice(idx, 1);
    }
    if (entry.timer !== null && typeof window !== "undefined") {
      window.clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.node.remove();
    if (reducedStrip.childElementCount === 0) {
      reducedStrip.hidden = true;
    }
  };

  const clear = (): void => {
    if (announceFlushTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(announceFlushTimer);
      announceFlushTimer = null;
    }
    pendingAnnouncementBursts.length = 0;
    lastAnnouncedAt = null;
    while (activeEntries.length > 0) {
      const entry = activeEntries.shift();
      if (!entry) break;
      if (entry.timer !== null && typeof window !== "undefined") {
        window.clearTimeout(entry.timer);
      }
      entry.node.remove();
    }
    floatingLayer.replaceChildren();
    reducedStrip.replaceChildren();
    reducedStrip.hidden = true;
  };

  const pushBurst = (burst: ReactionBurst): void => {
    scheduleBurstAnnouncement(burst);
    const reduced = isReducedMotion();
    const borderClass = BUBBLE_BORDER_CLASSES[burst.avatarColor] ?? BUBBLE_BORDER_CLASSES.amber;
    const maxNodes = reduced
      ? Math.min(REDUCED_MOTION_MAX_CHIPS, MAX_CONCURRENT_REACTION_NODES)
      : MAX_CONCURRENT_REACTION_NODES;

    while (activeEntries.length >= maxNodes) {
      const oldest = activeEntries[0];
      if (!oldest) break;
      removeEntry(oldest);
    }

    if (reduced) {
      reducedStrip.hidden = false;
      const chip = el(
        "div",
        {
          className: [
            "reaction-reduced-chip inline-flex items-center gap-1.5 rounded-full border bg-[#1a1d38]/90 px-2.5 py-1 shadow-lg backdrop-blur-md",
            borderClass,
          ].join(" "),
          dataset: {
            reactionNode: "true",
            reactionEmoji: burst.emoji,
            reactionPlayerId: burst.playerId,
          },
        },
        ...buildReactionPillContent(burst),
      );
      const entry: ActiveReactionEntry = { node: chip, timer: null };
      if (typeof window !== "undefined") {
        entry.timer = window.setTimeout(() => removeEntry(entry), REACTION_LIFETIME_MS);
      }
      activeEntries.push(entry);
      reducedStrip.appendChild(chip);
      return;
    }

    const lane = EDGE_LANES[laneCursor % EDGE_LANES.length] ?? EDGE_LANES[0];
    laneCursor += 1;

    const bubble = el(
      "div",
      {
        className: [
          "reaction-bubble absolute flex items-center gap-1.5 rounded-full border bg-[#1a1d38]/85 px-2.5 py-1 shadow-lg backdrop-blur-md",
          borderClass,
        ].join(" "),
        dataset: {
          reactionNode: "true",
          reactionEmoji: burst.emoji,
          reactionPlayerId: burst.playerId,
        },
      },
      ...buildReactionPillContent(burst),
    );

    if (lane.side === "right") {
      bubble.style.right = `${lane.offsetPx}px`;
    } else {
      bubble.style.left = `${lane.offsetPx}px`;
    }
    bubble.style.bottom = `${lane.startBottomPct}%`;

    const entry: ActiveReactionEntry = { node: bubble, timer: null };
    bubble.addEventListener(
      "animationend",
      () => {
        removeEntry(entry);
      },
      { once: true },
    );
    if (typeof window !== "undefined") {
      entry.timer = window.setTimeout(() => removeEntry(entry), REACTION_LIFETIME_MS);
    }

    activeEntries.push(entry);
    floatingLayer.appendChild(bubble);
  };

  return {
    element: root,
    pushBurst,
    clear,
    dispose: () => {
      clear();
      root.remove();
    },
  };
}
