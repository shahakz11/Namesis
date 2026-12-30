/**
 * Safe DOM creation helpers, bundled Lucide icons,
 * and reduced-motion-aware confetti utilities.
 */

import type confettiType from "canvas-confetti";
import { createElement as createLucideElement } from "lucide";
import type { CountryMetadata } from "@/data/countryMeta";
import { getLocale, getNumberLocale, type UiLocale } from "@/i18n";

export {
  applyCountryNameAttributes,
  applyUiLocaleAttributes,
  type CountryNameSpanOptions,
  createCountryNameSpan,
  isolateCountryNameText,
  isolateUiLocaleText,
  renderCanonicalizedName,
} from "./bidi";

type ConfettiFn = typeof confettiType;

let cachedConfetti: ConfettiFn | null = null;
let confettiLoaderPromise: Promise<ConfettiFn> | null = null;
let confettiCanvas: HTMLCanvasElement | null = null;
let confettiLauncher: confettiType.CreateTypes | null = null;
let confettiGeneration = 0;
const pendingConfettiTimers = new Set<number>();

function loadConfetti(): Promise<ConfettiFn> {
  if (cachedConfetti) {
    return Promise.resolve(cachedConfetti);
  }
  if (!confettiLoaderPromise) {
    confettiLoaderPromise = import("canvas-confetti")
      .then((mod) => {
        const fn = ((mod as { default?: ConfettiFn }).default ?? mod) as ConfettiFn;
        cachedConfetti = fn;
        return fn;
      })
      .catch((err) => {
        confettiLoaderPromise = null;
        throw err;
      });
  }
  return confettiLoaderPromise;
}

export type DomChild = Node | string | number | null | undefined | false;

export interface ElementOptions {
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

export interface SyncToggleButtonOptions {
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

export interface SyncActionButtonOptions {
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

function isElementFocusable(node: HTMLElement | null | undefined): node is HTMLElement {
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

export interface ListFocusRestoreOptions {
  /** CSS selector matching repeatable action items inside `container` (e.g., kick/remove buttons). */
  itemSelector: string;
  /** Ordered fallback targets used when no matching item survives the rebuild. */
  fallbacks?: ReadonlyArray<HTMLElement | null | undefined>;
}

/**
 * Runs a DOM mutation against `container` while preserving keyboard focus if (and only if)
 * `document.activeElement` was inside `container` before the mutation:
 * - If the previously focused element remains connected inside `container` and focusable,
 *   keeps focus on it (avoiding unnecessary jumps during keyed reconciliation).
 * - Otherwise, if a matching `itemSelector` element was focused, moves focus to the surviving
 *   item at the same index (or the previous item if the last item was removed), or falls back
 *   to `fallbacks`.
 * - Otherwise, restores focus by matching `id` inside `container`, or falls back to `fallbacks`.
 * - If focus was outside `container` (e.g., during remote updates), does not move focus.
 */
export function mutateContainerPreservingFocus(
  container: HTMLElement,
  mutate: () => void,
  options: ListFocusRestoreOptions,
): HTMLElement | null {
  const activeEl =
    typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const wasFocusedInside = Boolean(activeEl && container.contains(activeEl));

  let focusedItemIndex = -1;
  if (wasFocusedInside && activeEl) {
    const prevItems = Array.from(container.querySelectorAll<HTMLElement>(options.itemSelector));
    focusedItemIndex = prevItems.findIndex((item) => item === activeEl || item.contains(activeEl));
  }
  const activeId = wasFocusedInside && activeEl?.id ? activeEl.id : "";

  mutate();

  if (!wasFocusedInside || !activeEl) {
    return null;
  }

  if (container.contains(activeEl) && isElementFocusable(activeEl)) {
    if (document.activeElement !== activeEl) {
      activeEl.focus();
    }
    return activeEl;
  }

  if (focusedItemIndex !== -1) {
    const nextItems = Array.from(
      container.querySelectorAll<HTMLElement>(options.itemSelector),
    ).filter(isElementFocusable);
    if (nextItems.length > 0) {
      const nextTarget = nextItems[Math.min(focusedItemIndex, nextItems.length - 1)];
      if (nextTarget) {
        nextTarget.focus();
        return nextTarget;
      }
    }
    return focusFirstAvailable(...(options.fallbacks ?? []));
  }

  if (activeId && typeof document !== "undefined") {
    const sameIdEl = document.getElementById(activeId);
    if (sameIdEl && container.contains(sameIdEl) && isElementFocusable(sameIdEl)) {
      sameIdEl.focus();
      return sameIdEl;
    }
  }

  return focusFirstAvailable(...(options.fallbacks ?? []));
}

/**
 * Replaces `container`'s children while preserving keyboard focus if (and only if)
 * `document.activeElement` was inside `container` before the mutation:
 * - If a matching `itemSelector` element was focused, moves focus to the surviving item at the
 *   same index (or the previous item if the last item was removed), or falls back to `fallbacks`.
 * - If another element inside `container` was focused, keeps focus on it if still connected,
 *   restores focus by matching `id` inside `container`, or falls back to `fallbacks`.
 * - If focus was outside `container` (e.g., during remote updates), does not move focus.
 */
export function replaceChildrenPreservingFocus(
  container: HTMLElement,
  nodes: Node | readonly (Node | string)[],
  options: ListFocusRestoreOptions,
): HTMLElement | null {
  return mutateContainerPreservingFocus(
    container,
    () => {
      if (Array.isArray(nodes)) {
        container.replaceChildren(...nodes);
      } else {
        container.replaceChildren(nodes as Node);
      }
    },
    options,
  );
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
 * Renders a country flag + label pair where the decorative flag emoji is hidden from
 * assistive technologies (`aria-hidden="true"`), exposing only `meta.shortLabel` to
 * screen readers while preserving visual spacing and `textContent` parity.
 */
export function renderCountryLabel(
  meta: Pick<CountryMetadata, "flag" | "shortLabel">,
): DocumentFragment {
  const frag = document.createDocumentFragment();
  appendChildren(frag, [
    el("span", { text: meta.flag, attrs: { "aria-hidden": "true" } }),
    " ",
    el("span", { text: meta.shortLabel }),
  ]);
  return frag;
}

/**
 * Renders a decorative inline bullet separator (`•`) hidden from assistive technologies.
 */
export function decorativeSeparator(className = "text-slate-600"): HTMLSpanElement {
  return el("span", {
    className,
    text: "•",
    attrs: { "aria-hidden": "true" },
  });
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

/**
 * Formats a Hebrew count with explicit singular and plural forms so masculine and
 * feminine nouns remain grammatical (`"שחקן אחד"` vs `"2 שחקנים"`, `"0 שחקנים"`).
 */
export function formatHebrewCount(count: number, singularText: string, pluralNoun: string): string {
  return formatCount(count, singularText, pluralNoun, "he");
}

/**
 * Returns true when an error thrown by `navigator.share()` represents user cancellation (`AbortError`).
 */
export function isShareAbortError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "name" in err &&
    (err as { name?: unknown }).name === "AbortError"
  );
}

function getClipboardWriteText(text: string): ((value: string) => Promise<void>) | null {
  if (
    !text ||
    typeof navigator === "undefined" ||
    !navigator.clipboard ||
    typeof navigator.clipboard.writeText !== "function"
  ) {
    return null;
  }
  return navigator.clipboard.writeText.bind(navigator.clipboard);
}

/**
 * Copies text to clipboard using the Navigator Clipboard API.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  const writeText = getClipboardWriteText(text);
  if (!writeText) return false;
  try {
    await writeText(text);
    return true;
  } catch {
    // benign-catch: clipboard API denied or unavailable; caller handles false return
    return false;
  }
}

export type ShareOrCopyResult = "shared" | "aborted" | "copied" | "failed";

/**
 * Attempts native Web Share (`navigator.share(data)`), returning `"shared"` on success or
 * `"aborted"` when the user cancels the share sheet (`AbortError`). Otherwise falls back
 * to clipboard copy of `fallbackText` and returns `"copied"` or `"failed"`.
 */
export async function shareOrCopy(
  data: ShareData,
  fallbackText: string,
): Promise<ShareOrCopyResult> {
  if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
    try {
      await navigator.share(data);
      return "shared";
    } catch (err) {
      if (isShareAbortError(err)) {
        return "aborted";
      }
      // Fall back to clipboard
    }
  }
  const writeText = getClipboardWriteText(fallbackText);
  if (!writeText) return "failed";
  try {
    await writeText(fallbackText);
    return "copied";
  } catch {
    // benign-catch: clipboard fallback denied or unavailable; caller handles failed status
    return "failed";
  }
}

function getConfettiLauncher(confettiMod: ConfettiFn): confettiType.CreateTypes | null {
  if (typeof window === "undefined" || typeof document === "undefined" || !document.body) {
    return null;
  }

  if (confettiCanvas && confettiLauncher && confettiCanvas.isConnected) {
    return confettiLauncher;
  }

  const canvas = document.createElement("canvas");
  canvas.className = "fixed inset-0 w-full h-full pointer-events-none z-[100]";
  canvas.setAttribute("aria-hidden", "true");
  canvas.setAttribute("tabindex", "-1");
  canvas.dataset.confettiCanvas = "true";

  let launcher: confettiType.CreateTypes;
  try {
    launcher = confettiMod.create(canvas, { resize: true, useWorker: false });
  } catch {
    // benign-catch: canvas/confetti unsupported in headless or jsdom environments
    return null;
  }

  document.body.appendChild(canvas);
  confettiCanvas = canvas;
  confettiLauncher = launcher;
  return launcher;
}

/**
 * Stops any active confetti animation, cancels pending delayed bursts,
 * and invalidates any in-flight `canvas-confetti` dynamic imports.
 */
export function stopConfetti(): void {
  confettiGeneration += 1;
  if (typeof window !== "undefined") {
    for (const timerId of pendingConfettiTimers) {
      window.clearTimeout(timerId);
    }
  }
  pendingConfettiTimers.clear();
  if (confettiLauncher && typeof confettiLauncher.reset === "function") {
    try {
      confettiLauncher.reset();
    } catch {
      // benign-catch: ignore canvas reset errors in headless/jsdom environments
    }
  }
}

/**
 * Fires celebratory confetti while respecting `prefers-reduced-motion` and
 * safely no-oping in headless/canvas-less environments (e.g., jsdom).
 */
export function triggerConfetti(kind: "gem" | "podium"): void {
  if (isReducedMotion()) return;
  if (typeof window === "undefined" || typeof document === "undefined") return;

  const generation = confettiGeneration;

  const launch = (confettiMod: ConfettiFn): void => {
    if (generation !== confettiGeneration || isReducedMotion()) return;
    try {
      const fire = getConfettiLauncher(confettiMod);
      if (!fire) return;
      if (kind === "gem") {
        void fire({
          particleCount: 45,
          spread: 65,
          origin: { y: 0.62 },
          colors: ["#fbbf24", "#a78bfa", "#38bdf8", "#f472b6"],
        });
      } else {
        void fire({
          particleCount: 95,
          spread: 85,
          origin: { y: 0.58 },
          colors: ["#fbbf24", "#ec4899", "#8b5cf6", "#34d399", "#38bdf8"],
        });
        const timerId = window.setTimeout(() => {
          pendingConfettiTimers.delete(timerId);
          if (generation !== confettiGeneration || isReducedMotion()) return;
          try {
            const delayedFire = getConfettiLauncher(confettiMod);
            if (!delayedFire) return;
            void delayedFire({
              particleCount: 55,
              angle: 60,
              spread: 55,
              origin: { x: 0.1, y: 0.68 },
            });
            void delayedFire({
              particleCount: 55,
              angle: 120,
              spread: 55,
              origin: { x: 0.9, y: 0.68 },
            });
          } catch {
            // benign-catch: ignore canvas errors in headless browsers
          }
        }, 260);
        pendingConfettiTimers.add(timerId);
      }
    } catch {
      // benign-catch: ignore canvas errors in jsdom
    }
  };

  if (cachedConfetti) {
    launch(cachedConfetti);
    return;
  }

  void loadConfetti()
    .then((confettiMod) => {
      launch(confettiMod);
    })
    .catch(() => {
      // Gracefully no-op if canvas-confetti fails to load on a flaky network
    });
}
