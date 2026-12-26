/**
 * Shared screen-reader live-region announcer for Namesis (WCAG 2.2 SC 4.1.3).
 *
 * Design guarantees:
 * 1. Maintains persistent, always-rendered `sr-only` polite (`role="status"`) and
 *    assertive (`role="alert"`) live regions — never hidden with `display: none` or
 *    `hidden` and never re-parented across DOM ancestors during announcements.
 * 2. Supports modal-scoped live regions inside native `<dialog>` elements opened via
 *    `showModal()` so Top-Layer modal inertness never silences announcements.
 * 3. Alternates between two persistent slots per politeness channel so consecutive
 *    identical messages always trigger a fresh assistive-technology announcement.
 */

import { el } from "./dom";

export type AnnouncerPoliteness = "polite" | "assertive";
export type AnnouncerScopeKind = "root" | "dialog" | "fallback";

interface AnnouncerScope {
  readonly kind: AnnouncerScopeKind;
  readonly host: HTMLElement;
  readonly element: HTMLElement;
  readonly politeSlots: readonly [HTMLElement, HTMLElement];
  readonly assertiveSlots: readonly [HTMLElement, HTMLElement];
  politeIndex: 0 | 1;
  assertiveIndex: 0 | 1;
}

const scopeStack: AnnouncerScope[] = [];
let fallbackScope: AnnouncerScope | null = null;

function createLiveSlot(politeness: AnnouncerPoliteness, slotIndex: 0 | 1): HTMLElement {
  return el("div", {
    attrs: {
      role: politeness === "assertive" ? "alert" : "status",
      "aria-live": politeness,
      "aria-atomic": "true",
    },
    dataset: {
      namesisLiveRegion: politeness,
      namesisLiveSlot: String(slotIndex),
    },
  });
}

function createScope(host: HTMLElement, kind: AnnouncerScopeKind): AnnouncerScope {
  const politeSlot0 = createLiveSlot("polite", 0);
  const politeSlot1 = createLiveSlot("polite", 1);
  const assertiveSlot0 = createLiveSlot("assertive", 0);
  const assertiveSlot1 = createLiveSlot("assertive", 1);

  const element = el(
    "div",
    {
      className: "sr-only",
      dataset: {
        namesisAnnouncerScope: kind,
      },
    },
    politeSlot0,
    politeSlot1,
    assertiveSlot0,
    assertiveSlot1,
  );

  host.appendChild(element);

  return {
    kind,
    host,
    element,
    politeSlots: [politeSlot0, politeSlot1],
    assertiveSlots: [assertiveSlot0, assertiveSlot1],
    politeIndex: 0,
    assertiveIndex: 0,
  };
}

function isScopeUsable(scope: AnnouncerScope): boolean {
  if (!scope.element.isConnected) return false;
  if (scope.element.hidden || scope.element.inert) return false;
  if (scope.element.closest("[hidden], [inert]") !== null) return false;
  return true;
}

function pruneDisconnectedScopes(): void {
  for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
    if (!scopeStack[i]?.element.isConnected) {
      scopeStack.splice(i, 1);
    }
  }
  if (fallbackScope && !fallbackScope.element.isConnected) {
    fallbackScope = null;
  }
}

function resolveActiveScope(): AnnouncerScope | null {
  pruneDisconnectedScopes();

  for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
    const candidate = scopeStack[i];
    if (candidate && isScopeUsable(candidate)) {
      return candidate;
    }
  }

  if (typeof document === "undefined" || !document.body) {
    return null;
  }

  if (!fallbackScope?.element.isConnected) {
    fallbackScope = createScope(document.body, "fallback");
  }
  return isScopeUsable(fallbackScope) ? fallbackScope : null;
}

/**
 * Mounts a persistent `sr-only` announcer scope directly inside `container`.
 * Call once when mounting the app root (`"root"`) or creating a modal `<dialog>` (`"dialog"`).
 * Returns a cleanup function that unregisters and removes the scope.
 */
export function mountAnnouncerScope(
  container: HTMLElement,
  kind: Exclude<AnnouncerScopeKind, "fallback"> = "root",
): () => void {
  const scope = createScope(container, kind);
  scopeStack.push(scope);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const idx = scopeStack.lastIndexOf(scope);
    if (idx !== -1) {
      scopeStack.splice(idx, 1);
    }
    scope.element.remove();
  };
}

/**
 * Announces a status message through the currently active non-inert live region.
 * Never moves keyboard focus and never re-parents live-region nodes.
 */
export function announce(message: string, politeness: AnnouncerPoliteness = "polite"): void {
  const normalized = message.trim();
  if (!normalized) return;

  const scope = resolveActiveScope();
  if (!scope) return;

  if (politeness === "assertive") {
    const nextIndex: 0 | 1 = scope.assertiveIndex === 0 ? 1 : 0;
    const prevSlot = scope.assertiveSlots[scope.assertiveIndex];
    const nextSlot = scope.assertiveSlots[nextIndex];
    prevSlot.textContent = "";
    nextSlot.textContent = normalized;
    scope.assertiveIndex = nextIndex;
    return;
  }

  const nextIndex: 0 | 1 = scope.politeIndex === 0 ? 1 : 0;
  const prevSlot = scope.politeSlots[scope.politeIndex];
  const nextSlot = scope.politeSlots[nextIndex];
  prevSlot.textContent = "";
  nextSlot.textContent = normalized;
  scope.politeIndex = nextIndex;
}

export function announcePolite(message: string): void {
  announce(message, "polite");
}

export function announceAssertive(message: string): void {
  announce(message, "assertive");
}

/**
 * Returns the DOM container of the currently active announcer scope, if any.
 * Useful for verification and accessibility tests.
 */
export function getActiveAnnouncerElement(): HTMLElement | null {
  return resolveActiveScope()?.element ?? null;
}
