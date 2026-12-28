/**
 * Shared country-aware bidi (`dir`), language (`lang`, WCAG 2.2 SC 3.1.2),
 * `<bdi>` isolation, and canonicalized-name rendering helpers.
 *
 * All helpers derive `dir` and `lang` from `CountryMetadata` (`inputDir`, `inputLang`)
 * so switching between `IL` (Hebrew RTL) and `US` (English LTR) cleanly updates or
 * restores attributes without leaving stale `lang="en"` overrides.
 */

import { getCountryMeta } from "@/data/countryMeta";
import type { GameCountry, RoundResult } from "@/types";

export interface CountryTextSpanOptions {
  className?: string;
  /** Wrap in `<bdi>` instead of `<span>` to isolate inline mixed-direction text. */
  isolate?: boolean;
}

/**
 * Applies country-aware `dir` and `lang` attributes (`inputDir` / `inputLang`)
 * to `element` and returns it. Switching back to `IL` restores `dir="rtl"` and `lang="he"`.
 */
export function applyCountryTextAttributes<T extends Element>(
  element: T,
  country?: GameCountry | null,
): T {
  const meta = getCountryMeta(country);
  if (element.getAttribute("dir") !== meta.inputDir) {
    element.setAttribute("dir", meta.inputDir);
  }
  if (element.getAttribute("lang") !== meta.inputLang) {
    element.setAttribute("lang", meta.inputLang);
  }
  return element;
}

/**
 * Creates a `<span>` (or `<bdi>` when `options.isolate` is true) populated via `textContent`
 * with country-aware `dir` and `lang` attributes.
 */
export function createCountryTextSpan(
  text: string,
  country?: GameCountry | null,
  options?: CountryTextSpanOptions,
): HTMLElement {
  const node = document.createElement(options?.isolate ? "bdi" : "span");
  if (options?.className) {
    node.className = options.className;
  }
  node.textContent = text;
  return applyCountryTextAttributes(node, country);
}

/**
 * Convenience wrapper returning `<bdi dir="..." lang="...">text</bdi>` for inline
 * foreign-language or mixed-direction isolation inside Hebrew RTL copy.
 */
export function isolateCountryText(
  text: string,
  country?: GameCountry | null,
  className?: string,
): HTMLElement {
  return createCountryTextSpan(text, country, { className, isolate: true });
}

/**
 * Renders a player's submitted/canonicalized name safely for Results and Podium views:
 * - `"no_submission"` -> `"—"`
 * - Canonicalized name (`canonicalName !== submittedName`):
 *   - LTR (`US`): `<bdi dir="ltr" lang="en">${submittedName} → ${canonicalName}</bdi>`
 *   - RTL (`IL`): `<bdi dir="rtl" lang="he">${submittedName} ← ${canonicalName}</bdi>`
 * - Otherwise returns the plain submitted/canonical name (or `"—"` if empty).
 */
export function renderCanonicalizedName(
  submittedName: string,
  canonicalName: string | undefined,
  status: RoundResult["status"],
  country?: GameCountry | null,
): HTMLElement | string {
  if (status === "no_submission") {
    return "—";
  }
  if (canonicalName && canonicalName !== submittedName) {
    const meta = getCountryMeta(country);
    const arrow = meta.inputDir === "ltr" ? "→" : "←";
    return isolateCountryText(`${submittedName} ${arrow} ${canonicalName}`, country);
  }
  return submittedName || canonicalName || "—";
}
