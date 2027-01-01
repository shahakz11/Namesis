/**
 * Shared Tab focus-containment helpers for dialogs and non-modal popovers.
 *
 * Kept in a tiny zero-dependency module so eager shell UI (like `#audio-popover`)
 * can reuse `trapFocusOnTab` without pulling deferred `<dialog>` bundles into the
 * initial entry chunk.
 */

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

export function getFocusableElements(root: HTMLElement): HTMLElement[] {
  const candidates = root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  const result: HTMLElement[] = [];
  for (const node of candidates) {
    if (node.hidden) continue;
    if (node.tabIndex < 0) continue;
    if (node.getAttribute("aria-hidden") === "true") continue;
    if (node.closest("[hidden], [inert]") !== null) continue;
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const style = window.getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden") continue;
    }
    result.push(node);
  }
  return result;
}

export function trapFocusOnTab(ev: KeyboardEvent, dialogRoot: HTMLElement): void {
  if (ev.key !== "Tab") return;

  const focusables = getFocusableElements(dialogRoot);
  if (focusables.length === 0) {
    ev.preventDefault();
    dialogRoot.focus();
    return;
  }

  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (!first || !last) {
    ev.preventDefault();
    dialogRoot.focus();
    return;
  }
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  if (focusables.length === 1) {
    ev.preventDefault();
    first.focus();
    return;
  }

  if (ev.shiftKey) {
    if (!active || active === first || !dialogRoot.contains(active) || active === dialogRoot) {
      ev.preventDefault();
      last.focus();
    }
  } else if (!active || active === last || !dialogRoot.contains(active) || active === dialogRoot) {
    ev.preventDefault();
    first.focus();
  }
}
