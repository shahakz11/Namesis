/**
 * Deferred-only DOM/media helpers re-exported from `src/ui/dom.ts` so they stay
 * out of the precached Home app-shell `dom` chunk while remaining available to
 * lazy gameplay screens and components.
 */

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
