/**
 * Safe DOM creation helpers, bundled Lucide icons,
 * and re-exports of deferred focus/share/confetti utilities.
 */

import { createElement as createLucideElement } from "lucide";
import type { CountryMetadata } from "@/data/countryMeta";
import { getLocale, getNumberLocale, type UiLocale } from "@/i18n";
import { getFocusableElements } from "./focusTrap";

export { stopConfetti, triggerConfetti } from "./confetti";
export { mutateContainerPreservingFocus, replaceChildrenPreservingFocus } from "./domFocus";
export { copyToClipboard, shareOrCopy } from "./domShare";

export type DomChild = Node | string | number | null | undefined | false;

interface ElementOptions {
  className?: string;
  id?: string;
  text?: string;
  attrs?: Record<string, string | number | boolean | undefined | null>;
  dataset?: Record<string, string | undefined>;
  on?: Partial<{
    [K in keyof HTMLElementEventMap]: (ev: HTMLElementEventMap[K]) => void;
  }>;
}

/**
 * Creates an HTML element safely using `textContent` and explicit attributes.
 * Never sets `innerHTML`, making XSS injection structurally impossible.
 */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: ElementOptions = {},
  ...children: DomChild[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.id) node.id = options.id;
  if (options.className) node.className = options.className;
  if (options.text !== undefined) node.textContent = options.text;

  if (options.attrs) {
    for (const [key, val] of Object.entries(options.attrs)) {
      if (val === undefined || val === null || val === false) continue;
      if (val === true) {
        node.setAttribute(key, "");
      } else {
        node.setAttribute(key, String(val));
      }
    }
  }

  if (options.dataset) {
    for (const [key, val] of Object.entries(options.dataset)) {
      if (val !== undefined) {
        node.dataset[key] = val;
      }
    }
  }

  if (options.on) {
    for (const [eventName, handler] of Object.entries(options.on)) {
      if (typeof handler === "function") {
        node.addEventListener(eventName, handler as EventListener);
      }
    }
  }

  appendChildren(node, children);
  return node;
}

export function appendChildren(
  parent: Element | DocumentFragment,
  children: readonly DomChild[],
): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === "string" || typeof child === "number") {
      parent.appendChild(document.createTextNode(String(child)));
    } else {
      parent.appendChild(child);
    }
  }
}

/**
 * Sets or clears `aria-invalid="true"` and safely merges or removes `errorElementId`
 * inside space-separated `aria-describedby` tokens without disturbing unrelated IDs.
 * Removes `aria-describedby` completely when no tokens remain.
 */
export function setFieldError(
  input: HTMLElement | null | undefined,
  errorElementId: string,
  hasError: boolean,
): void {
  if (!input) return;

  const id = errorElementId.trim();
  const existingTokens = (input.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .filter(Boolean);

  if (hasError) {
    input.setAttribute("aria-invalid", "true");
    const nextTokens =
      id && !existingTokens.includes(id) ? [...existingTokens, id] : existingTokens;
    if (nextTokens.length > 0) {
      input.setAttribute("aria-describedby", nextTokens.join(" "));
    }
    return;
  }

  input.removeAttribute("aria-invalid");
  const nextTokens = id ? existingTokens.filter((token) => token !== id) : existingTokens;
  if (nextTokens.length > 0) {
    input.setAttribute("aria-describedby", nextTokens.join(" "));
  } else {
    input.removeAttribute("aria-describedby");
  }
}

interface SyncToggleButtonOptions {
  /** Current binary pressed state exposed via `aria-pressed="true"|"false"`. */
  pressed: boolean;
  /** Fixed accessible name preserved across pressed/unpressed transitions (WCAG 4.1.2 / APG). */
  ariaLabel?: string;
  /** Optional tooltip text. */
  title?: string;
}

/**
 * Synchronizes a true binary toggle button (`aria-pressed="true"|"false"`) while keeping
 * its accessible name stable across state transitions (WCAG 2.2 SC 4.1.2 & WAI-ARIA APG).
 */
export function syncToggleButton(
  button: HTMLButtonElement | null | undefined,
  options: SyncToggleButtonOptions,
): void {
  if (!button) return;
  button.setAttribute("aria-pressed", String(options.pressed));
  if (options.ariaLabel !== undefined) {
    button.setAttribute("aria-label", options.ariaLabel);
  }
  if (options.title !== undefined) {
    button.setAttribute("title", options.title);
  }
}

interface SyncSwitchButtonOptions {
  /** Current binary switch state exposed via `aria-checked="true"|"false"`. */
  checked: boolean;
  /** Fixed accessible name preserved across on/off transitions (WCAG 4.1.2 / APG). */
  ariaLabel?: string;
  /** Optional tooltip text. */
  title?: string;
}

/**
 * Synchronizes a binary switch button (`role="switch"` + `aria-checked="true"|"false"`)
 * while keeping its accessible name constant across state transitions (WCAG 2.2 SC 4.1.2).
 */
export function syncSwitchButton(
  button: HTMLButtonElement | null | undefined,
  options: SyncSwitchButtonOptions,
): void {
  if (!button) return;
  button.setAttribute("role", "switch");
  button.removeAttribute("aria-pressed");
  button.setAttribute("aria-checked", String(options.checked));
  if (options.ariaLabel !== undefined) {
    button.setAttribute("aria-label", options.ariaLabel);
  }
  if (options.title !== undefined) {
    button.setAttribute("title", options.title);
  }
}

interface SyncActionButtonOptions {
  /** Dynamic next-action accessible name, or `null` to remove `aria-label` when visible text names the button. */
  ariaLabel?: string | null;
  /** Optional tooltip text, or `null` to remove `title`. */
  title?: string | null;
}

/**
 * Synchronizes a dynamic next-action button (whose visible verb or accessible name changes
 * on activation) and ensures `aria-pressed` is omitted so assistive technologies never
 * announce contradictory state/action combinations.
 */
export function syncActionButton(
  button: HTMLButtonElement | null | undefined,
  options: SyncActionButtonOptions = {},
): void {
  if (!button) return;
  button.removeAttribute("aria-pressed");
  if (options.ariaLabel !== undefined) {
    if (options.ariaLabel === null) {
      button.removeAttribute("aria-label");
    } else {
      button.setAttribute("aria-label", options.ariaLabel);
    }
  }
  if (options.title !== undefined) {
    if (options.title === null) {
      button.removeAttribute("title");
    } else {
      button.setAttribute("title", options.title);
    }
  }
}

export function isElementFocusable(node: HTMLElement | null | undefined): node is HTMLElement {
  if (!node?.isConnected) return false;
  if ("disabled" in node && (node as HTMLButtonElement).disabled) return false;
  if (node.tabIndex < 0 && !node.hasAttribute("tabindex")) return false;

  let current: HTMLElement | null = node;
  while (current) {
    if (current.hidden || current.classList.contains("hidden")) return false;
    current = current.parentElement;
  }
  return true;
}

/**
 * Returns true when `document.activeElement` is `container` or a descendant of `container`.
 */
export function isFocusWithin(container: Node | null | undefined): boolean {
  if (typeof document === "undefined" || !container) return false;
  const active = document.activeElement;
  return Boolean(active && container.contains(active));
}

/**
 * Moves focus to the first connected, visible, enabled, focusable candidate element.
 * Returns the focused element, or `null` if no candidate could receive focus.
 */
export function focusFirstAvailable(
  ...candidates: ReadonlyArray<HTMLElement | null | undefined>
): HTMLElement | null {
  for (const candidate of candidates) {
    if (isElementFocusable(candidate)) {
      candidate.focus();
      return candidate;
    }
  }
  return null;
}

type DisableableElement = HTMLElement & { disabled: boolean };

/**
 * Safely transfers focus to the first available fallback target ONLY if `document.activeElement`
 * is currently inside `container`. Never steals focus when the user is focused elsewhere.
 */
export function transferFocusIfContained(
  container: Node | null | undefined,
  ...fallbacks: ReadonlyArray<HTMLElement | null | undefined>
): HTMLElement | null {
  if (!isFocusWithin(container)) return null;
  return focusFirstAvailable(...fallbacks);
}

/**
 * Sets `control.disabled = disabled`. When `disabled` becomes `true` and keyboard focus is
 * currently inside `control`, transfers focus to the first available fallback BEFORE disabling
 * so `document.activeElement` never drops to `document.body`.
 * Never steals focus when focus sits outside `control`.
 */
export function setDisabledPreservingFocus(
  control: DisableableElement | null | undefined,
  disabled: boolean,
  ...fallbacks: ReadonlyArray<HTMLElement | null | undefined>
): HTMLElement | null {
  if (!control) return null;
  let movedTo: HTMLElement | null = null;
  if (disabled && isFocusWithin(control)) {
    const pick = (list: ReadonlyArray<HTMLElement | null | undefined>) =>
      focusFirstAvailable(...list.filter((node) => node !== control));
    const dialog = control.closest<HTMLElement>('dialog,[role="dialog"]');
    movedTo = pick(fallbacks) ?? (dialog ? pick([...getFocusableElements(dialog), dialog]) : null);
  }
  control.disabled = disabled;
  return movedTo;
}

export type LucideIconNode = Parameters<typeof createLucideElement>[0];

/**
 * Renders a bundled Lucide SVG icon element directly (zero CDN dependency).
 */
export function icon(iconNode: LucideIconNode, className = "w-5 h-5"): SVGElement {
  const svg = createLucideElement(iconNode);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  if (className) {
    svg.setAttribute("class", className);
  }
  return svg;
}

/**
 * Renders a decorative inline glyph (emoji, symbol, or divider) hidden from assistive technologies.
 */
export function decorativeIcon(glyph: string, className?: string): HTMLSpanElement {
  return el("span", {
    className,
    text: glyph,
    attrs: { "aria-hidden": "true" },
  });
}

/**
 * Renders a country flag + label pair where the decorative flag emoji is hidden from
 * assistive technologies (`aria-hidden="true"`), exposing only `meta.shortLabel` to
 * screen readers while preserving visual spacing and `textContent` parity.
 */
export function renderCountryLabel(
  meta: Pick<CountryMetadata, "flag" | "shortLabel">,
): DocumentFragment {
  const frag = document.createDocumentFragment();
  appendChildren(frag, [decorativeIcon(meta.flag), " ", el("span", { text: meta.shortLabel })]);
  return frag;
}

/**
 * Renders a decorative inline bullet separator (`•`) hidden from assistive technologies.
 */
export function decorativeSeparator(className = "text-slate-600"): HTMLSpanElement {
  return decorativeIcon("•", className);
}

/**
 * Renders decorative masked glyphs (e.g. `"••••"`) inside an `aria-hidden="true"` span
 * paired with a `.sr-only` text span so screen readers announce the localized description
 * instead of raw bullet characters without placing `aria-label` on a generic container.
 */
export function renderMaskedValue(
  maskGlyphs: string,
  srLabel: string,
  glyphClassName?: string,
): DocumentFragment {
  const frag = document.createDocumentFragment();
  appendChildren(frag, [
    decorativeIcon(maskGlyphs, glyphClassName),
    el("span", { className: "sr-only", text: srLabel }),
  ]);
  return frag;
}

/**
 * Checks whether the user prefers reduced motion.
 */
export function isReducedMotion(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  } catch {
    // benign-catch: matchMedia unavailable in restricted environments
    return false;
  }
}

/**
 * Formats an integer using the active UI locale (`"he-IL"` or `"en-US"`),
 * or an explicitly supplied `UiLocale`.
 */
export function formatNumber(value: number, locale: UiLocale = getLocale()): string {
  return Number.isFinite(value) ? Math.round(value).toLocaleString(getNumberLocale(locale)) : "0";
}

/**
 * Formats a count with explicit singular and plural forms in the active UI locale
 * (e.g. `"שחקן אחד"` vs `"2 שחקנים"`, or `"1 player"` vs `"2 players"`).
 */
export function formatCount(
  count: number,
  singularText: string,
  pluralNoun: string,
  locale: UiLocale = getLocale(),
): string {
  const normalized = Number.isFinite(count) ? Math.round(count) : 0;
  if (normalized === 1) {
    return singularText;
  }
  return `${formatNumber(normalized, locale)} ${pluralNoun}`;
}

type ShortcutKeycapVariant = "subtle" | "on-accent";

/**
 * Renders a subtle desktop-only `<kbd dir="ltr" aria-hidden="true">` keycap badge
 * for host presentation shortcuts. Hidden on small viewports (`< sm`) and touch /
 * coarse-pointer devices via `.host-shortcut-hint`.
 */
export function shortcutKeycap(
  label: string,
  variant: ShortcutKeycapVariant = "subtle",
  options: { singleKey?: boolean; hidden?: boolean } = {},
): HTMLElement {
  const isSingleKey = options.singleKey ?? label !== "Enter";
  const toneClass =
    variant === "on-accent"
      ? "bg-black/25 border-white/25 text-white/90"
      : "bg-white/10 border-white/15 text-slate-200";
  return el("kbd", {
    className: `host-shortcut-hint hidden sm:inline-flex items-center justify-center px-1.5 py-0.5 rounded-md border font-mono text-[11px] font-semibold leading-none select-none shrink-0 ${toneClass}`,
    text: label,
    attrs: {
      dir: "ltr",
      "aria-hidden": "true",
      hidden: options.hidden ? true : undefined,
    },
    dataset: isSingleKey ? { singleKeyShortcut: "true" } : undefined,
  });
}

/**
 * Synchronizes `aria-keyshortcuts` attributes and desktop single-key `<kbd>` badges
 * within `container` whenever the single-key shortcuts preference changes.
 */
export function syncSingleKeyShortcutsInTree(container: ParentNode, enabled: boolean): void {
  const shortcutEls = container.querySelectorAll<HTMLElement>("[data-keyshortcuts-enabled]");
  for (const node of shortcutEls) {
    const nextValue = enabled
      ? (node.dataset.keyshortcutsEnabled ?? "")
      : (node.dataset.keyshortcutsDisabled ?? "");
    if (nextValue) {
      node.setAttribute("aria-keyshortcuts", nextValue);
    } else {
      node.removeAttribute("aria-keyshortcuts");
    }
  }

  const keycaps = container.querySelectorAll<HTMLElement>('kbd[data-single-key-shortcut="true"]');
  for (const kbd of keycaps) {
    kbd.hidden = !enabled;
  }
}
