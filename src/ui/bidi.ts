/**
 * Shared bidi (`dir`), language (`lang`, WCAG 2.2 SC 3.1.2), `<bdi>` isolation,
 * and canonicalized-name rendering helpers.
 *
 * Helpers are split into explicit families to prevent cross-locale regressions:
 * - **UI-locale helpers** (`applyUiLocaleAttributes`, `createUiLocaleTextSpan`,
 *   `isolateUiLocaleText`): derive `dir` and `lang` from active `UiLocale` (`getLocaleDir`)
 *   for localized UI chrome such as constraint banners, custom rule cards, validation
 *   messages, and recap badges.
 * - **Name-only helpers** (`applyCountryNameAttributes`, `createCountryNameSpan`,
 *   `isolateCountryNameText`, `renderCanonicalizedName`):
 *   derive `dir` and `lang` from `CountryMetadata` (`inputDir`, `inputLang`)
 *   exclusively for country-script player names, typed `#inp-guess` values, canonicalized
 *   name arrows, and raw country name chips.
 * - **Country input sync** (`syncCountryInputAttributes`): keeps `#inp-guess` in the
 *   active UI locale's `dir`/`lang` while empty (for its localized placeholder) and
 *   switches to dataset-country `inputDir`/`inputLang` as soon as `value.length > 0`.
 */

import { getCountryMeta } from "@/data/countryMeta";
import { getLocale, getLocaleDir, type UiLocale } from "@/i18n";
import type { GameCountry, RoundResult } from "@/types";
import { el } from "./dom";

/**
 * Matches inline LTR tokens that visually reverse inside RTL prose:
 * - Signed numbers (`+20`, `-15`), excluding Hebrew prefix hyphens like `מ-15` or `ב-0`
 * - Local storage key patterns (`namesis_*`)
 * - Backup transfer code prefixes/placeholders (`NMS1-...`, `NMS1-`)
 * - API endpoint paths (`/api/room`, `/api/telemetry`, `/api/rum`, `/api/*`)
 */
const LTR_TOKEN_PATTERN =
  /(?<![\p{L}\p{N}_/])[+-]\d+(?:[.,]\d+)*|namesis_[A-Za-z0-9_*-]+|NMS1-(?:\.\.\.|[A-Za-z0-9_-]*)|\/api\/[A-Za-z0-9_*-]+(?:\/[A-Za-z0-9_*-]+)*/gu;

interface CountryNameSpanOptions {
  className?: string;
  /** Wrap in `<bdi>` instead of `<span>` to isolate inline mixed-direction text. */
  isolate?: boolean;
}

/**
 * Applies active UI-locale `dir` and `lang` attributes (`"rtl"`/`"he"` or `"ltr"`/`"en"`)
 * to `element` and returns it. Use for localized UI copy (banners, rule cards, feedback).
 */
export function applyUiLocaleAttributes<T extends Element>(
  element: T,
  locale?: UiLocale | null,
): T {
  const resolvedLocale: UiLocale = locale ?? getLocale();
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
 * with active UI-locale `dir` and `lang` attributes for localized UI copy.
 */
export function createUiLocaleTextSpan(
  text: string,
  locale?: UiLocale | null,
  options?: CountryNameSpanOptions,
): HTMLElement {
  const node = document.createElement(options?.isolate ? "bdi" : "span");
  if (options?.className) {
    node.className = options.className;
  }
  node.textContent = text;
  return applyUiLocaleAttributes(node, locale);
}

/**
 * Returns `<bdi dir="..." lang="...">text</bdi>` scoped to the active UI locale
 * for isolating localized inline strings (e.g., constraint labels or rule summaries).
 */
export function isolateUiLocaleText(
  text: string,
  locale?: UiLocale | null,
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
  locale?: UiLocale | null,
): T {
  if (input.value.length > 0) {
    return applyCountryNameAttributes(input, country);
  }
  return applyUiLocaleAttributes(input, locale);
}

/**
 * Applies country-derived `dir` and `lang` attributes (`inputDir` / `inputLang`)
 * to `element` and returns it. Use strictly for country-script player names,
 * typed `#inp-guess` values, and raw country name chips — never for localized UI chrome.
 */
export function applyCountryNameAttributes<T extends Element>(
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
 * with country-derived `dir` and `lang` attributes for country-script player names.
 */
export function createCountryNameSpan(
  text: string,
  country?: GameCountry | null,
  options?: CountryNameSpanOptions,
): HTMLElement {
  const node = document.createElement(options?.isolate ? "bdi" : "span");
  if (options?.className) {
    node.className = options.className;
  }
  node.textContent = text;
  return applyCountryNameAttributes(node, country);
}

/**
 * Convenience wrapper returning `<bdi dir="..." lang="...">text</bdi>` for inline
 * isolation of country-script player names inside localized UI copy.
 */
export function isolateCountryNameText(
  text: string,
  country?: GameCountry | null,
  className?: string,
): HTMLElement {
  return createCountryNameSpan(text, country, { className, isolate: true });
}

/**
 * Renders a player's submitted/canonicalized name safely for Results and Podium views:
 * - `"no_submission"` -> `"—"`
 * - Canonicalized name (`canonicalName !== submittedName`):
 *   - LTR (`US`): `<bdi dir="ltr" lang="en">${submittedName} → ${canonicalName}</bdi>`
 *   - RTL (`IL`): `<bdi dir="rtl" lang="he">${submittedName} ← ${canonicalName}</bdi>`
 * - Otherwise wraps the non-empty submitted/canonical name in `<bdi dir="..." lang="...">`
 *   (or returns `"—"` if empty).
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
    return isolateCountryNameText(`${submittedName} ${arrow} ${canonicalName}`, country);
  }
  const displayName = submittedName || canonicalName;
  return displayName ? isolateCountryNameText(displayName, country) : "—";
}

/**
 * Wraps non-empty plain text in Unicode First Strong Isolate (`\u2068`) and
 * Pop Directional Isolate (`\u2069`) marks so cross-script names, nicknames,
 * and squad names do not reorder surrounding punctuation or parentheses in
 * plain-text share messages or HTML5 Canvas text calls.
 *
 * Returns `""` for empty strings and avoids double-wrapping text that is
 * already enclosed in a single outer FSI/PDI isolation pair.
 */
export function isolatePlainTextBidi(text: string): string {
  if (!text) {
    return "";
  }
  if (text.startsWith("\u2068") && text.endsWith("\u2069")) {
    let depth = 0;
    let singleOuterIsolation = true;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === "\u2068") {
        depth += 1;
      } else if (ch === "\u2069") {
        depth -= 1;
        if (depth < 0 || (depth === 0 && i < text.length - 1)) {
          singleOuterIsolation = false;
          break;
        }
      }
    }
    if (singleOuterIsolation && depth === 0) {
      return text;
    }
  }
  return `\u2068${text}\u2069`;
}

/**
 * Splits plain localized text into safe DOM `Node`s (`Text` and `<bdi dir="ltr">`),
 * isolating signed numbers (`+20`, `-15`) and technical identifiers (`namesis_*`,
 * `NMS1-...`, `/api/*`) when rendering in an RTL UI locale so punctuation and signs
 * do not visually reverse.
 *
 * In LTR locales (e.g. English), returns a single plain `Text` node (or `[]` when empty)
 * so English DOM and visual output remain unchanged. Never uses `innerHTML`.
 */
export function isolateLtrTokens(text: string, locale?: UiLocale | null): Node[] {
  if (!text) {
    return [];
  }
  const resolvedLocale: UiLocale = locale ?? getLocale();
  if (getLocaleDir(resolvedLocale) !== "rtl") {
    return [document.createTextNode(text)];
  }

  const nodes: Node[] = [];
  let cursor = 0;
  for (const match of text.matchAll(LTR_TOKEN_PATTERN)) {
    const start = match.index;
    const token = match[0];
    if (start > cursor) {
      nodes.push(document.createTextNode(text.slice(cursor, start)));
    }
    nodes.push(el("bdi", { attrs: { dir: "ltr" }, text: token }));
    cursor = start + token.length;
  }

  if (cursor === 0) {
    return [document.createTextNode(text)];
  }
  if (cursor < text.length) {
    nodes.push(document.createTextNode(text.slice(cursor)));
  }
  return nodes;
}
