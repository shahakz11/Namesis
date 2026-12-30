/**
 * Zero-dependency typed i18n module for Namesis (`"he"` | `"en"`).
 *
 * - Default Hebrew (`he`) catalog is bundled inline for zero-latency RTL boot.
 * - English (`en`) catalog is loaded lazily via dynamic `import("./en")` so
 *   Hebrew visitors never download English strings upfront.
 * - Persists explicit user choice in `namesis_ui_lang_v1` (independent of
 *   `selectedHomeCountry`) and syncs `document.documentElement.lang` & `dir`.
 */

import { loadUiLanguage, saveUiLanguage } from "@/network/storage";
import { extractCountryHintFromUrl, extractLocaleFromUrl } from "@/network/url";
import { recordChunkLoad } from "@/telemetry/bootBridge";
import { isValidUiLocale, type UiLocale } from "@/types";
import type { DeferredTranslationKey } from "./deferredHe";
import { type CoreTranslationKey, heCatalog } from "./he";

export type TranslationKey = CoreTranslationKey | DeferredTranslationKey;
export { isValidUiLocale, type UiLocale };

export type UiDir = "rtl" | "ltr";
export type NumberLocale = "he-IL" | "en-US";
export type TranslationParams = Readonly<Record<string, string | number>>;
export type LocaleListener = (locale: UiLocale) => void;

type TranslationCatalog = Readonly<Record<string, string>>;

let activeLocale: UiLocale = "he";
let enCoreCatalogCache: TranslationCatalog | null = null;
let enCoreCatalogPromise: Promise<TranslationCatalog> | null = null;
const extraHeCatalog: Record<string, string> = {};
let extraHeCatalogCount = 0;
let heDeferredCatalogLoaded = false;
let heDeferredCatalogPromise: Promise<void> | null = null;
const extraEnCatalog: Record<string, string> = {};
let enDeferredCatalogLoaded = false;
let enDeferredCatalogPromise: Promise<void> | null = null;
let deferredEnglishFallbackRendered = false;
let localeRequestSeq = 0;

function nowPerfMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/**
 * Registers additional Hebrew catalog entries from the deferred Hebrew chunk
 * without adding them to the initial entry bundle.
 */
export function registerHeCatalog(entries: Readonly<Record<string, string>>): void {
  Object.assign(extraHeCatalog, entries);
  extraHeCatalogCount = Object.keys(extraHeCatalog).length;
  heDeferredCatalogLoaded = true;
}

/**
 * Registers additional English catalog entries from the deferred English chunk
 * without adding them to the initial English boot payload.
 */
export function registerEnCatalog(entries: Readonly<Record<string, string>>): void {
  Object.assign(extraEnCatalog, entries);
  enDeferredCatalogLoaded = true;
  deferredEnglishFallbackRendered = false;
}

export function hasExtraHeCatalog(): boolean {
  return extraHeCatalogCount > 0;
}

const listeners = new Set<LocaleListener>();

export function getLocale(): UiLocale {
  return activeLocale;
}

export function getLocaleDir(locale: UiLocale = activeLocale): UiDir {
  return locale === "en" ? "ltr" : "rtl";
}

export function getNumberLocale(locale: UiLocale = activeLocale): NumberLocale {
  return locale === "en" ? "en-US" : "he-IL";
}

export function isEnglishCatalogLoaded(): boolean {
  return enCoreCatalogCache !== null;
}

export function isDeferredEnglishCatalogLoaded(): boolean {
  return enDeferredCatalogLoaded;
}

export function isDeferredHebrewCatalogLoaded(): boolean {
  return heDeferredCatalogLoaded;
}

function isVitestRuntime(): boolean {
  return (
    (typeof globalThis === "object" && "__vitest_worker__" in globalThis) ||
    (typeof process !== "undefined" && Boolean(process.env?.["VITEST"]))
  );
}

function parseBrowserLocale(languages: readonly string[] | null | undefined): UiLocale | null {
  if (!languages || languages.length === 0) {
    return null;
  }
  for (const raw of languages) {
    const normalized = raw.trim().toLowerCase();
    if (!normalized) continue;
    if (normalized === "he" || normalized.startsWith("he-") || normalized.startsWith("iw")) {
      return "he";
    }
    if (normalized === "en" || normalized.startsWith("en-")) {
      return "en";
    }
  }
  return null;
}

function readNavigatorLanguages(): readonly string[] {
  if (typeof navigator === "undefined") {
    return [];
  }
  if (Array.isArray(navigator.languages) && navigator.languages.length > 0) {
    return navigator.languages;
  }
  return typeof navigator.language === "string" && navigator.language ? [navigator.language] : [];
}

export interface ResolveInitialLocaleOptions {
  urlSearch?: string | null;
  saved?: UiLocale | null;
  browserLanguages?: readonly string[] | null;
}

/**
 * Resolves the initial UI locale:
 * 1. Explicit `?lang=he|en` query parameter in the URL (highest precedence for direct entry).
 * 2. Explicit persisted user choice in `namesis_ui_lang_v1`.
 * 3. US country hint (`?country=US` or `?c=US`, with `country` taking precedence over `c`) -> `"en"`.
 * 4. Browser language preference (`navigator.languages` / `navigator.language`).
 *    Skipped automatically in Vitest unless `browserLanguages` is explicitly
 *    provided so hermetic jsdom tests remain deterministic in Hebrew.
 * 5. Default `"he"`.
 */
export function resolveInitialLocale(options: ResolveInitialLocaleOptions = {}): UiLocale {
  const urlSearch =
    options.urlSearch !== undefined
      ? options.urlSearch
      : typeof window !== "undefined" && window.location
        ? window.location.search
        : "";
  const urlLocale = urlSearch ? extractLocaleFromUrl(urlSearch) : null;
  if (urlLocale) {
    return urlLocale;
  }

  const saved = options.saved !== undefined ? options.saved : loadUiLanguage();
  if (isValidUiLocale(saved)) {
    return saved;
  }

  const urlCountry = urlSearch ? extractCountryHintFromUrl(urlSearch) : null;
  if (urlCountry === "US") {
    return "en";
  }

  if (options.browserLanguages !== undefined) {
    return parseBrowserLocale(options.browserLanguages) ?? "he";
  }

  if (isVitestRuntime()) {
    return "he";
  }

  return parseBrowserLocale(readNavigatorLanguages()) ?? "he";
}

/**
 * Applies `lang`, `dir`, and manifest link metadata to `document`.
 */
export function applyDocumentLocale(locale: UiLocale = activeLocale): void {
  if (typeof document === "undefined" || !document.documentElement) {
    return;
  }
  const root = document.documentElement;
  const dir = getLocaleDir(locale);
  if (root.lang !== locale) {
    root.lang = locale;
  }
  if (root.dir !== dir) {
    root.dir = dir;
  }
  const browserBanner = document.getElementById("namesis-browser-banner");
  if (browserBanner && browserBanner.getAttribute("dir") !== dir) {
    browserBanner.setAttribute("dir", dir);
  }
  const manifestHref = `/manifest${locale === "en" ? ".en" : ""}.webmanifest`;
  const manifestLink = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  if (manifestLink && manifestLink.getAttribute("href") !== manifestHref) {
    manifestLink.setAttribute("href", manifestHref);
  }
}

async function loadEnglishCoreCatalog(): Promise<TranslationCatalog> {
  if (enCoreCatalogCache) {
    return enCoreCatalogCache;
  }
  if (!enCoreCatalogPromise) {
    enCoreCatalogPromise = import("./en")
      .then((coreMod) => {
        enCoreCatalogCache = coreMod.enCatalog;
        return enCoreCatalogCache;
      })
      .catch((err) => {
        enCoreCatalogPromise = null;
        throw err;
      });
  }
  return enCoreCatalogPromise;
}

/**
 * Lazily loads the deferred English catalog (`./deferredEn`) on demand using a
 * single-flight promise. Clears the pending promise on failure so subsequent
 * attempts can retry cleanly.
 */
export async function ensureDeferredEnglishCatalog(): Promise<void> {
  if (enDeferredCatalogLoaded) {
    return;
  }
  if (!enDeferredCatalogPromise) {
    const startMs = nowPerfMs();
    enDeferredCatalogPromise = import("./deferredEn")
      .then((deferredMod) => {
        const hadFallback = deferredEnglishFallbackRendered;
        registerEnCatalog(deferredMod.deferredEnCatalog);
        recordChunkLoad("deferredEn", Math.max(0, nowPerfMs() - startMs), "ok");
        if (activeLocale === "en" && hasExtraHeCatalog() && hadFallback) {
          notifyListeners(activeLocale);
        }
      })
      .catch((err) => {
        enDeferredCatalogPromise = null;
        recordChunkLoad("deferredEn", Math.max(0, nowPerfMs() - startMs), "error");
        throw err;
      });
  }
  return enDeferredCatalogPromise;
}

/**
 * Lazily loads the deferred Hebrew catalog (`./deferredHe`) on demand using a
 * single-flight promise. Clears the pending promise on failure so subsequent
 * attempts can retry cleanly.
 */
export async function ensureDeferredHebrewCatalog(): Promise<void> {
  if (heDeferredCatalogLoaded) {
    return;
  }
  if (!heDeferredCatalogPromise) {
    heDeferredCatalogPromise = import("./deferredHe")
      .then((deferredMod) => {
        registerHeCatalog(deferredMod.deferredHeCatalog);
      })
      .catch((err) => {
        heDeferredCatalogPromise = null;
        throw err;
      });
  }
  return heDeferredCatalogPromise;
}

function notifyListeners(locale: UiLocale): void {
  for (const listener of Array.from(listeners)) {
    listener(locale);
  }
}

export interface SetLocaleOptions {
  persist?: boolean;
  includeDeferred?: boolean;
}

/**
 * Switches the active UI locale, lazily loading the core English catalog on
 * demand when switching to `"en"`. Also loads the deferred English catalog when
 * `extraHeCatalog` is already populated or `options.includeDeferred` is true.
 * Persists to `namesis_ui_lang_v1` by default, updates
 * `document.documentElement.lang` & `dir`, and notifies subscribers.
 */
export async function setLocale(
  nextLocale: UiLocale,
  options: SetLocaleOptions = {},
): Promise<UiLocale> {
  const target: UiLocale = isValidUiLocale(nextLocale) ? nextLocale : "he";
  const persist = options.persist !== false;
  const seq = ++localeRequestSeq;

  if (target === "en") {
    const shouldLoadDeferred = options.includeDeferred ?? hasExtraHeCatalog();
    const loads: Promise<unknown>[] = [];
    if (!enCoreCatalogCache) {
      loads.push(loadEnglishCoreCatalog());
    }
    if (shouldLoadDeferred && !enDeferredCatalogLoaded) {
      loads.push(ensureDeferredEnglishCatalog());
    }
    if (loads.length > 0) {
      await Promise.all(loads);
      if (seq !== localeRequestSeq) {
        return activeLocale;
      }
    }
  } else {
    const shouldLoadDeferred = options.includeDeferred ?? enDeferredCatalogLoaded;
    if (shouldLoadDeferred && !heDeferredCatalogLoaded) {
      await ensureDeferredHebrewCatalog();
      if (seq !== localeRequestSeq) {
        return activeLocale;
      }
    }
  }

  const changed = activeLocale !== target;
  activeLocale = target;
  if (target === "he") {
    deferredEnglishFallbackRendered = false;
  }

  if (persist) {
    saveUiLanguage(target);
  }
  applyDocumentLocale(target);

  if (changed) {
    notifyListeners(target);
  }
  return activeLocale;
}

/**
 * Initializes i18n at app boot. Applies `lang` & `dir` immediately to prevent
 * direction flicker, and loads the English catalog if `"en"` is active.
 */
export async function initI18n(options: ResolveInitialLocaleOptions = {}): Promise<UiLocale> {
  const initial = resolveInitialLocale(options);
  applyDocumentLocale(initial);
  if (initial === "he") {
    activeLocale = "he";
    return "he";
  }
  return setLocale("en", { persist: false });
}

/**
 * Subscribes to active UI locale changes. Returns an unsubscribe cleanup callback.
 */
export function subscribeLocale(listener: LocaleListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function interpolate(template: string, params?: TranslationParams): string {
  if (!params) {
    return template;
  }
  return template.replace(/\{(\w+)\}/g, (match, key: string) => {
    if (Object.hasOwn(params, key)) {
      return String(params[key]);
    }
    return match;
  });
}

/**
 * Looks up a compile-time checked translation key in a specific UI locale
 * (falling back to Hebrew if the English catalog is not yet loaded) and
 * interpolates `{param}` tokens.
 */
export function tLocale(locale: UiLocale, key: TranslationKey, params?: TranslationParams): string {
  const heLookup = (heCatalog as TranslationCatalog)[key] ?? extraHeCatalog[key];
  const enLookup = enCoreCatalogCache?.[key] ?? extraEnCatalog[key];
  if (
    locale === "en" &&
    activeLocale === "en" &&
    !enDeferredCatalogLoaded &&
    enLookup === undefined &&
    Object.hasOwn(extraHeCatalog, key)
  ) {
    deferredEnglishFallbackRendered = true;
  }
  const template = locale === "en" ? (enLookup ?? heLookup) : heLookup;
  return interpolate(template ?? key, params);
}

/**
 * Returns true if `key` is a valid compile-time translation key in the catalog.
 */
export function hasTranslationKey(key: string): key is TranslationKey {
  return (
    Object.hasOwn(heCatalog, key) ||
    Object.hasOwn(extraHeCatalog, key) ||
    (enCoreCatalogCache !== null && Object.hasOwn(enCoreCatalogCache, key)) ||
    Object.hasOwn(extraEnCatalog, key)
  );
}

/**
 * Looks up a compile-time checked translation key in the active UI locale
 * (falling back to Hebrew if the English catalog is not loaded) and
 * interpolates `{param}` tokens.
 */
export function t(key: TranslationKey, params?: TranslationParams): string {
  return tLocale(activeLocale, key, params);
}

/**
 * Formats a list of strings with locale-appropriate conjunctions
 * (`" ו-"` in Hebrew, `" and "` / `", and "` in English).
 */
export function formatLocalizedList(
  items: readonly string[],
  locale: UiLocale = activeLocale,
): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0] ?? "";
  if (locale === "en") {
    if (items.length === 2) return `${items[0]} and ${items[1]}`;
    return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
  }
  if (items.length === 2) return `${items[0]} ו-${items[1]}`;
  return `${items.slice(0, -1).join(", ")} ו-${items[items.length - 1]}`;
}

/**
 * Formats a numeric rank with locale-appropriate ordinal suffixes
 * (`"1st"`, `"2nd"`, `"3rd"`, `"4th"`, `"11th"`, `"21st"` in English;
 * plain digits in Hebrew where `"מקום {rank}"` is used).
 */
export function formatRankOrdinal(rank: number, locale: UiLocale = activeLocale): string {
  if (locale !== "en") return String(rank);
  const absRank = Math.abs(Math.trunc(rank));
  const mod100 = absRank % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${rank}th`;
  switch (absRank % 10) {
    case 1:
      return `${rank}st`;
    case 2:
      return `${rank}nd`;
    case 3:
      return `${rank}rd`;
    default:
      return `${rank}th`;
  }
}

/**
 * Resets in-memory i18n state for hermetic unit tests.
 */
export function resetI18nForTests(options?: {
  clearCatalogCache?: boolean;
  clearExtraHeCatalog?: boolean;
}): void {
  localeRequestSeq += 1;
  activeLocale = "he";
  deferredEnglishFallbackRendered = false;
  listeners.clear();
  if (options?.clearCatalogCache) {
    enCoreCatalogCache = null;
    enCoreCatalogPromise = null;
    for (const key of Object.keys(extraEnCatalog)) {
      delete extraEnCatalog[key];
    }
    enDeferredCatalogLoaded = false;
    enDeferredCatalogPromise = null;
  }
  if (options?.clearExtraHeCatalog) {
    for (const key of Object.keys(extraHeCatalog)) {
      delete extraHeCatalog[key];
    }
    extraHeCatalogCount = 0;
    heDeferredCatalogLoaded = false;
    heDeferredCatalogPromise = null;
  }
  applyDocumentLocale("he");
}
