/**
 * Shared accessible error & disconnect recovery banner and action-button primitives.
 *
 * Accessibility guarantees (WCAG 2.2 AA):
 * 1. SC 1.4.3 Contrast (Minimum): Primary danger recovery actions enforce `.btn-action-danger`
 *    (`--color-rose-700`, #c20039, 6.26:1 contrast against #ffffff) instead of low-contrast
 *    rose-500 fills.
 * 2. SC 2.5.5 / SC 2.5.8 Target Size: Every recovery action button enforces `min-h-[44px]`.
 * 3. SC 4.1.3 Status Messages: Banners never attach `role="status"`, `role="alert"`, or
 *    `aria-live` to containers that toggle `hidden` or wrap interactive `<button>` controls;
 *    instead, visible status/error updates are routed through `src/ui/announcer.ts`.
 */

import { type AnnouncerPoliteness, announceAssertive, announcePolite } from "../announcer";
import { type DomChild, el, icon, type LucideIconNode } from "../dom";

export type RecoveryActionVariant = "danger" | "primary" | "neutral" | "amber" | "amber-busy";
export type RecoveryActionShape = "pill" | "rounded";
export type RecoveryActionSize = "sm" | "md";

export interface RecoveryActionButtonOptions {
  id?: string;
  label: string;
  variant: RecoveryActionVariant;
  shape?: RecoveryActionShape;
  size?: RecoveryActionSize;
  iconNode?: LucideIconNode;
  iconClassName?: string;
  className?: string;
  disabled?: boolean;
  busy?: boolean;
  onClick?: (ev: MouseEvent) => void;
}

const RECOVERY_ACTION_BASE_CLASS =
  "min-h-[44px] inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-50 disabled:cursor-not-allowed";

const RECOVERY_ACTION_VARIANT_CLASSES: Record<RecoveryActionVariant, string> = {
  danger:
    "btn-action-danger active:scale-[0.98] border border-rose-400/30 text-white font-bold shadow-md shadow-rose-950/50",
  primary: "btn-primary-glow text-white font-bold shadow-md shadow-purple-950/40",
  neutral:
    "bg-slate-900/80 hover:bg-slate-800 active:scale-[0.98] border border-slate-600/80 text-slate-200 font-semibold",
  amber:
    "bg-amber-500/15 hover:bg-amber-500/25 active:scale-[0.98] border border-amber-400/35 text-amber-200 font-bold",
  "amber-busy":
    "bg-amber-500/25 border border-amber-400/40 text-amber-100 font-bold opacity-80 cursor-not-allowed",
};

const RECOVERY_ACTION_SHAPE_CLASSES: Record<RecoveryActionShape, string> = {
  pill: "rounded-full",
  rounded: "rounded-xl",
};

const RECOVERY_ACTION_SIZE_CLASSES: Record<RecoveryActionSize, string> = {
  sm: "px-3.5 py-2 text-xs",
  md: "px-4 py-2 text-sm",
};

function buildRecoveryActionClassName(options: RecoveryActionButtonOptions): string {
  const shape = options.shape ?? "pill";
  const size = options.size ?? "md";
  return [
    RECOVERY_ACTION_BASE_CLASS,
    RECOVERY_ACTION_SHAPE_CLASSES[shape],
    RECOVERY_ACTION_SIZE_CLASSES[size],
    RECOVERY_ACTION_VARIANT_CLASSES[options.variant],
    options.className ?? "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Updates an existing recovery action button strictly in-place so focus and listeners are preserved.
 */
export function updateRecoveryActionButton(
  button: HTMLButtonElement,
  options: RecoveryActionButtonOptions,
): void {
  button.className = buildRecoveryActionClassName(options);
  button.disabled = Boolean(options.disabled);
  if (options.busy) {
    button.setAttribute("aria-busy", "true");
  } else {
    button.removeAttribute("aria-busy");
  }

  const children: DomChild[] = [];
  if (options.iconNode) {
    children.push(icon(options.iconNode, options.iconClassName ?? "w-4 h-4 shrink-0"));
  }
  children.push(el("span", { text: options.label }));
  button.replaceChildren(...(children.filter(Boolean) as Node[]));
}

/**
 * Creates an accessible recovery action button with a 44px minimum touch target
 * and WCAG 2.2 AA-compliant contrast tokens.
 */
export function createRecoveryActionButton(
  options: RecoveryActionButtonOptions,
): HTMLButtonElement {
  const button = el("button", {
    id: options.id,
    attrs: { type: "button" },
    on: options.onClick ? { click: options.onClick } : undefined,
  });
  updateRecoveryActionButton(button, options);
  return button;
}

export interface RecoveryBannerOptions {
  id: string;
  tag?: "section" | "div";
  className?: string;
  hidden?: boolean;
  politeness?: AnnouncerPoliteness;
  children?: readonly DomChild[];
}

export interface RecoveryBannerView {
  element: HTMLElement;
  setVisible: (visible: boolean) => void;
  setClassName: (className: string) => void;
  announce: (message: string, politeness?: AnnouncerPoliteness) => void;
  resetAnnouncement: () => void;
}

/**
 * Creates a recovery banner container without `role="status"`, `role="alert"`, or `aria-live`
 * attributes, routing visible status and error updates through `src/ui/announcer.ts`.
 */
export function createRecoveryBanner(options: RecoveryBannerOptions): RecoveryBannerView {
  const defaultPoliteness: AnnouncerPoliteness = options.politeness ?? "polite";
  let lastAnnounced = "";

  const element = el(
    options.tag ?? "section",
    {
      id: options.id,
      className: options.className,
      attrs: options.hidden === false ? undefined : { hidden: true },
    },
    ...(options.children ?? []),
  );

  const resetAnnouncement = (): void => {
    lastAnnounced = "";
  };

  const setVisible = (visible: boolean): void => {
    element.hidden = !visible;
    if (!visible) {
      resetAnnouncement();
    }
  };

  const setClassName = (className: string): void => {
    element.className = className;
  };

  const announceMessage = (
    message: string,
    politeness: AnnouncerPoliteness = defaultPoliteness,
  ): void => {
    const normalized = message.trim();
    if (!normalized) {
      resetAnnouncement();
      return;
    }
    if (normalized === lastAnnounced) return;
    lastAnnounced = normalized;
    if (politeness === "assertive") {
      announceAssertive(normalized);
    } else {
      announcePolite(normalized);
    }
  };

  return {
    element,
    setVisible,
    setClassName,
    announce: announceMessage,
    resetAnnouncement,
  };
}
