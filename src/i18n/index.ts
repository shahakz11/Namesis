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
let enCatalogCache: TranslationCatalog | null = null;
let enCatalogPromise: Promise<TranslationCatalog> | null = null;
const extraHeCatalog: Record<string, string> = {};
let localeRequestSeq = 0;

/**
 * Registers additional Hebrew catalog entries from lazy-loaded UI chunks
 * (screens, modals) without adding them to the initial entry bundle.
 */
export function registerHeCatalog(entries: Readonly<Record<string, string>>): void {
  Object.assign(extraHeCatalog, entries);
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
  return enCatalogCache !== null;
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
  saved?: UiLocale | null;
  browserLanguages?: readonly string[] | null;
}

/**
 * Resolves the initial UI locale:
 * 1. Explicit persisted user choice in `namesis_ui_lang_v1` (always wins).
 * 2. Browser language preference (`navigator.languages` / `navigator.language`).
 *    Skipped automatically in Vitest unless `browserLanguages` is explicitly
 *    provided so hermetic jsdom tests remain deterministic in Hebrew.
 * 3. Default `"he"`.
 */
export function resolveInitialLocale(options: ResolveInitialLocaleOptions = {}): UiLocale {
  const saved = options.saved !== undefined ? options.saved : loadUiLanguage();
  if (isValidUiLocale(saved)) {
    return saved;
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
 * Applies `lang` and `dir` metadata to `document.documentElement`.
 */
export function applyDocumentLocale(locale: UiLocale = activeLocale): void {
  if (typeof document === "undefined" || !document.documentElement) {
    return;
  }
  const dir = getLocaleDir(locale);
  if (document.documentElement.lang !== locale) {
    document.documentElement.lang = locale;
  }
  if (document.documentElement.dir !== dir) {
    document.documentElement.dir = dir;
  }
  const browserBanner = document.getElementById("namesis-browser-banner");
  if (browserBanner && browserBanner.getAttribute("dir") !== dir) {
    browserBanner.setAttribute("dir", dir);
  }
}

async function loadEnglishCatalog(): Promise<TranslationCatalog> {
  if (enCatalogCache) {
    return enCatalogCache;
  }
  if (!enCatalogPromise) {
    enCatalogPromise = Promise.all([import("./en"), import("./deferredEn")])
      .then(([coreMod, deferredMod]) => {
        enCatalogCache = { ...coreMod.enCatalog, ...deferredMod.deferredEnCatalog };
        return enCatalogCache;
      })
      .catch((err) => {
        enCatalogPromise = null;
        throw err;
      });
  }
  return enCatalogPromise;
}

function notifyListeners(locale: UiLocale): void {
  for (const listener of Array.from(listeners)) {
    listener(locale);
  }
}

export interface SetLocaleOptions {
  persist?: boolean;
}

/**
 * Switches the active UI locale, lazily loading the English catalog on demand
 * when switching to `"en"`. Persists to `namesis_ui_lang_v1` by default,
 * updates `document.documentElement.lang` & `dir`, and notifies subscribers.
 */
export async function setLocale(
  nextLocale: UiLocale,
  options: SetLocaleOptions = {},
): Promise<UiLocale> {
  const target: UiLocale = isValidUiLocale(nextLocale) ? nextLocale : "he";
  const persist = options.persist !== false;
  const seq = ++localeRequestSeq;

  if (target === "en" && !enCatalogCache) {
    await loadEnglishCatalog();
    if (seq !== localeRequestSeq) {
      return activeLocale;
    }
  }

  const changed = activeLocale !== target;
  activeLocale = target;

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
  const template = locale === "en" && enCatalogCache ? (enCatalogCache[key] ?? heLookup) : heLookup;
  return interpolate(template ?? key, params);
}

/**
 * Returns true if `key` is a valid compile-time translation key in the catalog.
 */
export function hasTranslationKey(key: string): key is TranslationKey {
  return Object.hasOwn(heCatalog, key) || Object.hasOwn(extraHeCatalog, key);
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
export function resetI18nForTests(options?: { clearCatalogCache?: boolean }): void {
  localeRequestSeq += 1;
  activeLocale = "he";
  listeners.clear();
  if (options?.clearCatalogCache) {
    enCatalogCache = null;
    enCatalogPromise = null;
  }
  applyDocumentLocale("he");
}
