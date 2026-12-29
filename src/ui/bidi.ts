/**
 * Shared bidi (`dir`), language (`lang`, WCAG 2.2 SC 3.1.2), `<bdi>` isolation,
 * and canonicalized-name rendering helpers.
 *
 * IMPORTANT — Choose the right helper family so decoupled cross-script play
 * (`EN` UI + `IL` dataset, or `HE` UI + `US` dataset) stays accurate:
 * - **UI-locale helpers** (`applyUiLocaleTextAttributes`, `createUiLocaleTextSpan`,
 *   `isolateUiLocaleText`): Use for ALL UI-localized prose — constraint titles and
 *   descriptions, live validation feedback, submit errors, screen-reader labels,
 *   custom rule lists, and empty placeholders. Derives `dir` from `getLocaleDir(locale)`
 *   and `lang` from `locale ?? getLocale()`.
 * - **Dataset-country helpers** (`applyCountryTextAttributes`, `createCountryTextSpan`,
 *   `isolateCountryText`, `renderCanonicalizedName`): Use STRICTLY for dataset-script
 *   names (submitted/canonicalized player guesses, name insight headings/switchers,
 *   How-to-Play example names). Derives `dir` and `lang` from `CountryMetadata`
 *   (`inputDir`, `inputLang`).
 * - **Country input sync** (`syncCountryInputAttributes`): Use for `#inp-guess` so an
 *   empty input renders its UI-localized placeholder in the UI locale's `dir`/`lang`,
 *   and switches to the dataset country's `inputDir`/`inputLang` as soon as `value.length > 0`.
 */

import { getCountryMeta } from "@/data/countryMeta";
import { getLocale, getLocaleDir } from "@/i18n";
import type { GameCountry, RoundResult, UiLocale } from "@/types";

export interface CountryTextSpanOptions {
  className?: string;
  /** Wrap in `<bdi>` instead of `<span>` to isolate inline mixed-direction text. */
  isolate?: boolean;
}

/**
 * Applies UI-locale `dir` and `lang` attributes (`getLocaleDir(locale)` / `locale ?? getLocale()`)
 * to `element` and returns it.
 *
 * Use this for UI-localized prose (constraint labels/descriptions, validation feedback,
 * screen-reader labels, custom rule cards) — never `applyCountryTextAttributes`.
 */
export function applyUiLocaleTextAttributes<T extends Element>(element: T, locale?: UiLocale): T {
  const resolvedLocale = locale ?? getLocale();
  const dir = getLocaleDir(resolvedLocale);
  if (element.getAttribute("dir") !== dir) {
    element.setAttribute("dir", dir);
  }
  if (element.getAttribute("lang") !== resolvedLocale) {
    element.setAttribute("lang", resolvedLocale);
  }
  return element;
}

/**
 * Creates a `<span>` (or `<bdi>` when `options.isolate` is true) populated via `textContent`
 * with UI-locale `dir` and `lang` attributes.
 *
 * Use this for UI-localized prose rather than dataset-script names.
 */
export function createUiLocaleTextSpan(
  text: string,
  locale?: UiLocale,
  options?: CountryTextSpanOptions,
): HTMLElement {
  const node = document.createElement(options?.isolate ? "bdi" : "span");
  if (options?.className) {
    node.className = options.className;
  }
  node.textContent = text;
  return applyUiLocaleTextAttributes(node, locale);
}

/**
 * Convenience wrapper returning `<bdi dir="..." lang="...">text</bdi>` scoped to the
 * active (or requested) UI locale for inline UI-localized copy.
 */
export function isolateUiLocaleText(
  text: string,
  locale?: UiLocale,
  className?: string,
): HTMLElement {
  return createUiLocaleTextSpan(text, locale, { className, isolate: true });
}

/**
 * Syncs `dir` and `lang` on a dataset-name input (such as `#inp-guess`):
 * - When `input.value.length === 0`, applies UI-locale `dir` and `lang` so the
 *   UI-localized placeholder renders without flipped punctuation.
 * - When `input.value.length > 0`, applies dataset-country `inputDir` and `inputLang`
 *   so typed guesses render in the dataset script direction.
 */
export function syncCountryInputAttributes<T extends HTMLInputElement | HTMLTextAreaElement>(
  input: T,
  country?: GameCountry | null,
  locale?: UiLocale,
): T {
  if (input.value.length > 0) {
    return applyCountryTextAttributes(input, country);
  }
  return applyUiLocaleTextAttributes(input, locale);
}

/**
 * Applies dataset-country `dir` and `lang` attributes (`inputDir` / `inputLang`)
 * to `element` and returns it. Switching back to `IL` restores `dir="rtl"` and `lang="he"`.
 *
 * Scoped strictly to dataset-script names (never UI-localized constraints, labels, or feedback).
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
 * with dataset-country `dir` and `lang` attributes.
 *
 * Scoped strictly to dataset-script names.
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
 * dataset-script name isolation inside UI copy.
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
