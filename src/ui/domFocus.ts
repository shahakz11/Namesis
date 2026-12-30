/**
 * Focus-preserving DOM container mutation helpers (used by deferred gameplay screens).
 */

import { focusFirstAvailable, isElementFocusable } from "./dom";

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
