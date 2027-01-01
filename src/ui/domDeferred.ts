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
 * Builds button label content from a visible `<span>` and an optional `.sr-only`
 * context suffix. Prepends a leading space to the `.sr-only` text unless it already
 * starts with whitespace or a comma separator so screen readers never merge words.
 */
export function buttonLabelWithSrContext(
  visibleLabel: string,
  srSuffix?: string | null,
): DocumentFragment {
  const frag = document.createDocumentFragment();
  const visibleSpan = document.createElement("span");
  visibleSpan.textContent = visibleLabel;
  frag.appendChild(visibleSpan);

  const trimmedSuffix = srSuffix?.trim();
  if (trimmedSuffix && srSuffix) {
    const srSpan = document.createElement("span");
    srSpan.className = "sr-only";
    srSpan.textContent = /^[,\s]/.test(srSuffix) ? srSuffix : ` ${trimmedSuffix}`;
    frag.appendChild(srSpan);
  }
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
