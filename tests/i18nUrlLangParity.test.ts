import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyDocumentLocale,
  hasTranslationKey,
  resetI18nForTests,
  resolveInitialLocale,
  setLocale,
  t,
} from "@/i18n";
import { UI_LANG_STORAGE_KEY } from "@/network/protocol";
import { saveUiLanguage } from "@/network/storage/preferences";
import { extractCountryHintFromUrl, extractLocaleFromUrl } from "@/network/url";
import { localizeWireError } from "@/ui/session/errorMessages";

describe("URL ?lang= parity, manifest neutrality, and bilingual landmarks", () => {
  const originalUrl = window.location.href;
  let root: HTMLDivElement;
  let cleanup: (() => void) | null = null;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    delete window.__NAMESIS_LOCALE__;
    resetI18nForTests({ clearCatalogCache: true });
    root = document.createElement("div");
    root.id = "app";
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    document.body.replaceChildren();
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", originalUrl);
    delete window.__NAMESIS_LOCALE__;
    resetI18nForTests();
  });

  it("extractLocaleFromUrl parses ?lang=he|en safely and rejects unsupported values and non-http(s) URLs", () => {
    expect(extractLocaleFromUrl("?lang=en")).toBe("en");
    expect(extractLocaleFromUrl("?lang=he")).toBe("he");
    expect(extractLocaleFromUrl("?lang=EN")).toBe("en");
    expect(extractLocaleFromUrl("?lang=%20he%20")).toBe("he");
    expect(extractLocaleFromUrl("https://namesis.netlify.app/?lang=en&country=US#top")).toBe("en");
    expect(extractLocaleFromUrl("http://localhost:5173/?room=K7P2M&lang=he")).toBe("he");
    expect(extractLocaleFromUrl("/?lang=en#hash")).toBe("en");

    expect(extractLocaleFromUrl("?lang=fr")).toBeNull();
    expect(extractLocaleFromUrl("?lang=en-US")).toBeNull();
    expect(extractLocaleFromUrl("?lang=")).toBeNull();
    expect(extractLocaleFromUrl("?country=US&room=K7P2M")).toBeNull();
    expect(extractLocaleFromUrl("javascript:alert(1)?lang=en")).toBeNull();
    expect(extractLocaleFromUrl("file:///index.html?lang=en")).toBeNull();
    expect(extractLocaleFromUrl("data:text/html,?lang=en")).toBeNull();
    expect(extractLocaleFromUrl("")).toBeNull();
  });

  it("extractCountryHintFromUrl reads country first then c and rejects invalid values or non-http(s) URLs", () => {
    expect(extractCountryHintFromUrl("?country=US")).toBe("US");
    expect(extractCountryHintFromUrl("?country=il")).toBe("IL");
    expect(extractCountryHintFromUrl("?c=US")).toBe("US");
    expect(extractCountryHintFromUrl("?daily=2026-05-01&c=US&target=420")).toBe("US");
    expect(extractCountryHintFromUrl("?preset=1f&c=us&n=Mix")).toBe("US");
    expect(extractCountryHintFromUrl("?country=IL&c=US")).toBe("IL");
    expect(extractCountryHintFromUrl("?country=INVALID&c=US")).toBe("US");
    expect(extractCountryHintFromUrl("https://namesis.netlify.app/?c=US#top")).toBe("US");
    expect(extractCountryHintFromUrl("?c=GB")).toBe("GB");
    expect(extractCountryHintFromUrl("?c=FR")).toBe("FR");
    expect(extractCountryHintFromUrl("?c=DE")).toBeNull();
    expect(extractCountryHintFromUrl("?c=")).toBeNull();
    expect(extractCountryHintFromUrl("javascript:alert(1)?c=US")).toBeNull();
    expect(extractCountryHintFromUrl("")).toBeNull();
  });

  it("resolveInitialLocale prioritizes ?lang=, saved preference, ?country=US/?c=US, and browser languages", () => {
    expect(
      resolveInitialLocale({
        urlSearch: "?lang=en",
        saved: "he",
        browserLanguages: ["he-IL"],
      }),
    ).toBe("en");
    expect(
      resolveInitialLocale({
        urlSearch: "?lang=he",
        saved: "en",
        browserLanguages: ["en-US"],
      }),
    ).toBe("he");
    expect(
      resolveInitialLocale({
        urlSearch: "?country=US&lang=he",
        saved: null,
        browserLanguages: ["en-US"],
      }),
    ).toBe("he");
    expect(
      resolveInitialLocale({
        urlSearch: "?daily=2026-05-01&c=US&target=420&lang=he",
        saved: null,
        browserLanguages: ["en-US"],
      }),
    ).toBe("he");
    expect(
      resolveInitialLocale({
        urlSearch: "?lang=fr",
        saved: "en",
        browserLanguages: ["he-IL"],
      }),
    ).toBe("en");
    expect(
      resolveInitialLocale({
        urlSearch: "?lang=invalid",
        saved: null,
        browserLanguages: ["en-US"],
      }),
    ).toBe("en");
    expect(
      resolveInitialLocale({
        urlSearch: "?country=US",
        saved: null,
        browserLanguages: ["he-IL"],
      }),
    ).toBe("en");
    expect(
      resolveInitialLocale({
        urlSearch: "?daily=2026-05-01&c=US&target=420",
        saved: null,
        browserLanguages: ["he-IL"],
      }),
    ).toBe("en");
    expect(
      resolveInitialLocale({
        urlSearch: "?preset=1f&c=US",
        saved: null,
        browserLanguages: ["fr-FR"],
      }),
    ).toBe("en");
    expect(
      resolveInitialLocale({
        urlSearch: "?country=US",
        saved: "he",
        browserLanguages: ["en-US"],
      }),
    ).toBe("he");
    expect(
      resolveInitialLocale({
        urlSearch: "?daily=2026-05-01&c=US&target=420",
        saved: "he",
        browserLanguages: ["en-US"],
      }),
    ).toBe("he");
    expect(
      resolveInitialLocale({
        urlSearch: "?country=IL&c=US",
        saved: null,
        browserLanguages: ["he-IL"],
      }),
    ).toBe("he");

    window.history.replaceState({}, "", "/?lang=en");
    saveUiLanguage("he");
    expect(resolveInitialLocale()).toBe("en");

    window.localStorage.clear();
    window.history.replaceState({}, "", "/?daily=2026-05-01&c=US&target=420");
    expect(resolveInitialLocale()).toBe("en");
  });

  it("applyDocumentLocale swaps <link rel=manifest> href between English and Hebrew manifests", () => {
    const existing = document.head.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    const created = !existing;
    const manifestLink = existing ?? document.createElement("link");
    manifestLink.rel = "manifest";
    manifestLink.setAttribute("href", "/manifest.webmanifest");
    if (created) {
      document.head.appendChild(manifestLink);
    }

    try {
      applyDocumentLocale("en");
      expect(manifestLink.getAttribute("href")).toBe("/manifest.en.webmanifest");

      applyDocumentLocale("he");
      expect(manifestLink.getAttribute("href")).toBe("/manifest.webmanifest");
    } finally {
      if (created) {
        manifestLink.remove();
      } else {
        manifestLink.setAttribute("href", "/manifest.webmanifest");
      }
    }
  });

  it("boots into English LTR on ?lang=en without overwriting saved namesis_ui_lang_v1 preference", async () => {
    saveUiLanguage("he");
    window.history.replaceState({}, "", "/?lang=en");

    const initial = resolveInitialLocale();
    applyDocumentLocale(initial);
    const locale = initial === "en" ? await setLocale("en", { persist: false }) : initial;
    expect(locale).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dir).toBe("ltr");
    expect(window.localStorage.getItem(UI_LANG_STORAGE_KEY)).toBe("he");
  });

  it("pre-paint ES5 script in index.html respects ?lang=he|en ahead of localStorage", () => {
    const indexHtml = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    const bootStylesIndex = indexHtml.indexOf('id="namesis-boot-styles"');
    const scriptMatch = indexHtml.slice(0, bootStylesIndex).match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    const prePaintScript = scriptMatch![1] ?? "";

    // ?lang=en overrides saved "he"
    saveUiLanguage("he");
    window.history.replaceState({}, "", "/?country=US&lang=en");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dir).toBe("ltr");

    // ?lang=he overrides saved "en"
    saveUiLanguage("en");
    window.history.replaceState({}, "", "/?lang=he");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("he");
    expect(document.documentElement.lang).toBe("he");
    expect(document.documentElement.dir).toBe("rtl");

    // Invalid ?lang= falls back to saved "en"
    saveUiLanguage("en");
    window.history.replaceState({}, "", "/?lang=fr");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dir).toBe("ltr");

    // ?country=US without ?lang= or saved locale selects English LTR
    window.localStorage.clear();
    window.history.replaceState({}, "", "/?country=US");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dir).toBe("ltr");

    // Saved "he" takes precedence over ?country=US when ?lang= is absent
    saveUiLanguage("he");
    window.history.replaceState({}, "", "/?country=US");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("he");
    expect(document.documentElement.lang).toBe("he");
    expect(document.documentElement.dir).toBe("rtl");

    // Explicit ?lang=he overrides ?country=US even without saved locale
    window.localStorage.clear();
    window.history.replaceState({}, "", "/?country=US&lang=he");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("he");
    expect(document.documentElement.lang).toBe("he");
    expect(document.documentElement.dir).toBe("rtl");

    // ?c=US (daily/preset deep link) without ?lang= or saved locale selects English LTR
    window.localStorage.clear();
    window.history.replaceState({}, "", "/?daily=2026-05-01&c=US&target=420");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dir).toBe("ltr");

    // Saved "he" takes precedence over ?c=US when ?lang= is absent
    saveUiLanguage("he");
    window.history.replaceState({}, "", "/?preset=1f&c=US");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("he");
    expect(document.documentElement.lang).toBe("he");
    expect(document.documentElement.dir).toBe("rtl");

    // Explicit ?lang=he overrides ?c=US even without saved locale
    window.localStorage.clear();
    window.history.replaceState({}, "", "/?preset=1f&c=US&lang=he");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("he");
    expect(document.documentElement.lang).toBe("he");
    expect(document.documentElement.dir).toBe("rtl");

    // country=IL takes precedence over c=US
    window.localStorage.clear();
    window.history.replaceState({}, "", "/?country=IL&c=US");
    const origLangs = Object.getOwnPropertyDescriptor(navigator, "languages");
    Object.defineProperty(navigator, "languages", { value: ["he-IL"], configurable: true });
    try {
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
      window.eval(prePaintScript);
      expect(window.__NAMESIS_LOCALE__).toBe("he");
      expect(document.documentElement.lang).toBe("he");
      expect(document.documentElement.dir).toBe("rtl");
    } finally {
      if (origLangs) {
        Object.defineProperty(navigator, "languages", origLangs);
      } else {
        delete (navigator as { languages?: unknown }).languages;
      }
    }
  });

  it("pre-paint ES5 script synchronously selects link[rel=manifest] and keeps static fallback inside <noscript>", () => {
    const indexHtml = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    const htmlWithoutNoscript = indexHtml.replace(/<noscript>[\s\S]*?<\/noscript>/gi, "");
    expect(htmlWithoutNoscript).not.toMatch(/<link\s+[^>]*rel=["']manifest["'][^>]*>/i);
    expect(indexHtml).toMatch(
      /<noscript>\s*<link\s+rel=["']manifest["']\s+href=["']\/manifest\.webmanifest["']\s*\/?>\s*<\/noscript>/i,
    );

    const bootStylesIndex = indexHtml.indexOf('id="namesis-boot-styles"');
    const scriptMatch = indexHtml.slice(0, bootStylesIndex).match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    const prePaintScript = scriptMatch![1] ?? "";

    const origLangs = Object.getOwnPropertyDescriptor(navigator, "languages");
    for (const existing of document.querySelectorAll('link[rel="manifest"]')) {
      existing.remove();
    }

    const assertSingleManifestHref = (expectedHref: string) => {
      const links = document.querySelectorAll('link[rel="manifest"]');
      expect(links).toHaveLength(1);
      expect(links[0]?.getAttribute("href")).toBe(expectedHref);
    };

    try {
      // 1. ?lang=en inserts /manifest.en.webmanifest
      window.localStorage.clear();
      window.history.replaceState({}, "", "/?lang=en");
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
      window.eval(prePaintScript);
      assertSingleManifestHref("/manifest.en.webmanifest");

      // 2. ?country=US updates the single link to /manifest.en.webmanifest
      window.localStorage.clear();
      window.history.replaceState({}, "", "/?country=US");
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
      window.eval(prePaintScript);
      assertSingleManifestHref("/manifest.en.webmanifest");

      // 3. ?c=US selects /manifest.en.webmanifest
      window.localStorage.clear();
      window.history.replaceState({}, "", "/?daily=2026-05-01&c=US&target=420");
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
      window.eval(prePaintScript);
      assertSingleManifestHref("/manifest.en.webmanifest");

      // 4. Saved "en" preference selects /manifest.en.webmanifest
      saveUiLanguage("en");
      window.history.replaceState({}, "", "/");
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
      window.eval(prePaintScript);
      assertSingleManifestHref("/manifest.en.webmanifest");

      // 5. English navigator.languages selects /manifest.en.webmanifest
      window.localStorage.clear();
      window.history.replaceState({}, "", "/");
      Object.defineProperty(navigator, "languages", {
        value: ["en-US", "he-IL"],
        configurable: true,
      });
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
      window.eval(prePaintScript);
      assertSingleManifestHref("/manifest.en.webmanifest");

      // 6. ?lang=he selects /manifest.webmanifest
      window.history.replaceState({}, "", "/?lang=he");
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
      window.eval(prePaintScript);
      assertSingleManifestHref("/manifest.webmanifest");

      // 7. Hebrew navigator.languages selects /manifest.webmanifest
      window.localStorage.clear();
      window.history.replaceState({}, "", "/");
      Object.defineProperty(navigator, "languages", {
        value: ["he-IL", "en-US"],
        configurable: true,
      });
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
      window.eval(prePaintScript);
      assertSingleManifestHref("/manifest.webmanifest");
    } finally {
      if (origLangs) {
        Object.defineProperty(navigator, "languages", origLangs);
      } else {
        delete (navigator as { languages?: unknown }).languages;
      }
      for (const link of document.querySelectorAll('link[rel="manifest"]')) {
        link.remove();
      }
    }
  });

  it("keeps public/manifest.webmanifest direction-neutral while preserving bilingual metadata and start_url", () => {
    const manifest = JSON.parse(
      readFileSync(resolve(process.cwd(), "public/manifest.webmanifest"), "utf8"),
    ) as Record<string, unknown>;

    expect("lang" in manifest).toBe(false);
    expect(manifest["dir"]).toBe("auto");
    expect(manifest["start_url"]).toBe("/");
    expect(String(manifest["name"])).toContain("משחק השמות הנדירים");
    expect(String(manifest["name"])).toContain("Rare Names Party Game");
    expect(String(manifest["description"])).toContain("משחק מסיבות");
    expect(String(manifest["description"])).toContain("rare names party game");
  });

  it("publishes public/manifest.en.webmanifest with shared id, English metadata, localized shortcuts, and English screenshot labels", () => {
    const repoRoot = process.cwd();
    const manifest = JSON.parse(
      readFileSync(resolve(repoRoot, "public/manifest.en.webmanifest"), "utf8"),
    ) as {
      id?: string;
      lang?: string;
      dir?: string;
      start_url?: string;
      name?: string;
      short_name?: string;
      description?: string;
      shortcuts?: Array<{
        name?: string;
        short_name?: string;
        description?: string;
        url?: string;
      }>;
      screenshots?: Array<{
        src?: string;
        sizes?: string;
        type?: string;
        form_factor?: string;
        label?: string;
      }>;
    };
    const heManifest = JSON.parse(
      readFileSync(resolve(repoRoot, "public/manifest.webmanifest"), "utf8"),
    ) as {
      screenshots?: Array<{ src?: string; form_factor?: string }>;
    };

    const hebrewPattern = /[\u0590-\u05FF]/;
    expect(manifest.id).toBe("/");
    expect(manifest.lang).toBe("en");
    expect(manifest.dir).toBe("ltr");
    expect(manifest.start_url).toBe("/?lang=en");
    expect(manifest.name).toBeTruthy();
    expect(manifest.description).toBeTruthy();
    expect(manifest.name).not.toMatch(hebrewPattern);
    expect(manifest.description).not.toMatch(hebrewPattern);

    const dailyShortcut = manifest.shortcuts?.find((s) => s.url === "/?mode=daily&lang=en");
    const soloShortcut = manifest.shortcuts?.find((s) => s.url === "/?mode=solo&lang=en");
    expect(dailyShortcut).toBeDefined();
    expect(soloShortcut).toBeDefined();
    for (const shortcut of [dailyShortcut!, soloShortcut!]) {
      expect(shortcut.name).toBeTruthy();
      expect(shortcut.short_name).toBeTruthy();
      expect(shortcut.description).toBeTruthy();
      expect(shortcut.name).not.toMatch(hebrewPattern);
      expect(shortcut.short_name).not.toMatch(hebrewPattern);
      expect(shortcut.description).not.toMatch(hebrewPattern);
    }

    const narrowShot = manifest.screenshots?.find((s) => s.form_factor === "narrow");
    const wideShot = manifest.screenshots?.find((s) => s.form_factor === "wide");
    expect(narrowShot).toBeDefined();
    expect(wideShot).toBeDefined();
    expect(narrowShot?.src).toBe("/screenshots/mobile-home-en.png");
    expect(narrowShot?.sizes).toBe("390x844");
    expect(narrowShot?.type).toBe("image/png");
    expect(wideShot?.src).toBe("/screenshots/desktop-home-en.png");
    expect(wideShot?.sizes).toBe("1280x800");
    expect(wideShot?.type).toBe("image/png");

    const heScreenshotSrcs = new Set(heManifest.screenshots?.map((s) => s.src) ?? []);
    for (const [shot, expectedWidth, expectedHeight] of [
      [narrowShot!, 390, 844],
      [wideShot!, 1280, 800],
    ] as const) {
      expect(shot.label).toBeTruthy();
      expect(shot.label).not.toMatch(hebrewPattern);
      expect(heScreenshotSrcs.has(shot.src)).toBe(false);
      const localPath = resolve(repoRoot, "public", shot.src!.replace(/^\/+/, ""));
      expect(existsSync(localPath)).toBe(true);
      const pngBytes = readFileSync(localPath);
      // Verify PNG signature and IHDR width/height match manifest sizes
      expect(pngBytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(
        true,
      );
      expect(pngBytes.readUInt32BE(16)).toBe(expectedWidth);
      expect(pngBytes.readUInt32BE(20)).toBe(expectedHeight);
    }
  });

  it("labels both static and noscript overview landmarks bilingually with English h3 subheadings", () => {
    const indexHtml = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    const doc = new DOMParser().parseFromString(indexHtml, "text/html");

    const staticOverview = doc.getElementById("namesis-static-overview");
    expect(staticOverview).not.toBeNull();
    expect(staticOverview?.getAttribute("aria-labelledby")).toBe(
      "namesis-overview-heading namesis-overview-heading-en",
    );
    expect(doc.getElementById("namesis-overview-heading")?.tagName).toBe("H2");
    expect(doc.getElementById("namesis-overview-heading-en")?.tagName).toBe("H2");
    const staticEnSection = staticOverview?.querySelector('[dir="ltr"][lang="en"]');
    const staticEnH3 = staticEnSection?.querySelector("h3.namesis-overview-subheading");
    expect(staticEnH3).not.toBeNull();
    expect(staticEnH3?.textContent?.trim().length).toBeGreaterThan(0);

    const noscriptMatches = [...indexHtml.matchAll(/<noscript>([\s\S]*?)<\/noscript>/g)];
    const bodyNoscriptHtml = noscriptMatches[noscriptMatches.length - 1]?.[1] ?? "";
    const noscriptDoc = new DOMParser().parseFromString(bodyNoscriptHtml, "text/html");
    const noscriptGuide = noscriptDoc.querySelector("section.namesis-overview-card");
    expect(noscriptGuide).not.toBeNull();
    expect(noscriptGuide?.getAttribute("aria-labelledby")).toBe(
      "namesis-noscript-guide-heading namesis-noscript-guide-heading-en",
    );
    expect(noscriptDoc.getElementById("namesis-noscript-guide-heading")?.tagName).toBe("H2");
    expect(noscriptDoc.getElementById("namesis-noscript-guide-heading-en")?.tagName).toBe("H2");
    const noscriptEnSection = noscriptGuide?.querySelector('[dir="ltr"][lang="en"]');
    const noscriptEnH3 = noscriptEnSection?.querySelector("h3.namesis-overview-subheading");
    expect(noscriptEnH3).not.toBeNull();
    expect(noscriptEnH3?.textContent?.trim().length).toBeGreaterThan(0);
  });

  it("localizes nav.fullscreen* labels, tooltips, and toasts in Hebrew and English", async () => {
    resetI18nForTests();
    expect(t("nav.fullscreenEnter")).toBe("מסך מלא");
    expect(t("nav.fullscreenExit")).toBe("יציאה ממסך מלא");
    expect(t("nav.fullscreenEnterTitle")).toBe("מעבר למסך מלא (F)");
    expect(t("nav.fullscreenExitTitle")).toBe("יציאה ממסך מלא (F)");
    expect(t("nav.fullscreenEnteredToast")).toBe("מצב מסך מלא הופעל");
    expect(t("nav.fullscreenExitedToast")).toBe("יציאה ממצב מסך מלא");

    await setLocale("en", { persist: false });
    expect(t("nav.fullscreenEnter")).toBe("Enter fullscreen");
    expect(t("nav.fullscreenExit")).toBe("Exit fullscreen");
    expect(t("nav.fullscreenEnterTitle")).toBe("Enter fullscreen (F)");
    expect(t("nav.fullscreenExitTitle")).toBe("Exit fullscreen (F)");
    expect(t("nav.fullscreenEnteredToast")).toBe("Fullscreen enabled");
    expect(t("nav.fullscreenExitedToast")).toBe("Exited fullscreen");
  });

  it("localizes Friendly Nicknames wire error codes in Hebrew and English", async () => {
    resetI18nForTests();
    const codes = [
      "FRIENDLY_NICKNAMES_ENFORCED",
      "FRIENDLY_NICKNAMES_INACTIVE",
      "NICKNAME_REROLLS_EXHAUSTED",
    ] as const;

    for (const code of codes) {
      expect(hasTranslationKey(`we.${code}`)).toBe(true);
    }

    expect(t("we.FRIENDLY_NICKNAMES_ENFORCED")).toBe(
      "לא ניתן להזין כינוי מותאם אישית כשמצב כינויים ידידותיים פעיל",
    );
    expect(t("we.FRIENDLY_NICKNAMES_INACTIVE")).toBe(
      "הגרלת כינוי זמינה רק כשמצב כינויים ידידותיים פעיל",
    );
    expect(t("we.NICKNAME_REROLLS_EXHAUSTED")).toBe("לא נותרו הגרלות כינוי");

    await setLocale("en", { persist: false });
    expect(t("we.FRIENDLY_NICKNAMES_ENFORCED")).toBe(
      "Custom nicknames are disabled while Friendly Nicknames mode is active",
    );
    expect(t("we.FRIENDLY_NICKNAMES_INACTIVE")).toBe(
      "Nickname reroll is only available while Friendly Nicknames mode is active",
    );
    expect(t("we.NICKNAME_REROLLS_EXHAUSTED")).toBe("No nickname rerolls remaining");
  });

  it("localizes Team Mode wire error codes in Hebrew and English via localizeWireError without fallback", async () => {
    resetI18nForTests();
    const rawFallback = "__RAW_ENGLISH_FALLBACK__";

    expect(localizeWireError("TEAM_LOBBY_ONLY", rawFallback, "room")).toBe(
      "ניתן לשנות קבוצות רק בלובי",
    );
    expect(localizeWireError("TEAM_MODE_INACTIVE", rawFallback, "room")).toBe(
      "מצב קבוצות אינו פעיל בחדר זה",
    );
    expect(localizeWireError("INVALID_TEAM", rawFallback, "room")).toBe("הקבוצה שנבחרה אינה קיימת");

    await setLocale("en", { persist: false });
    expect(localizeWireError("TEAM_LOBBY_ONLY", rawFallback, "room")).toBe(
      "Teams can only be changed in the lobby",
    );
    expect(localizeWireError("TEAM_MODE_INACTIVE", rawFallback, "room")).toBe(
      "Team Mode is not active in this room",
    );
    expect(localizeWireError("INVALID_TEAM", rawFallback, "room")).toBe(
      "Requested team does not exist",
    );
  });

  it("guardrail: every HostErrorCode and ClientTransportErrorCode in src/types.ts resolves without raw English fallback", async () => {
    const typesSource = readFileSync(resolve(process.cwd(), "src/types.ts"), "utf8");
    const extractUnionLiterals = (typeName: string): string[] => {
      const match = typesSource.match(
        new RegExp(`export\\s+type\\s+${typeName}\\s*=([\\s\\S]*?);`),
      );
      expect(match, `Could not find union type ${typeName} in src/types.ts`).not.toBeNull();
      const literals = Array.from(match![1]!.matchAll(/"([A-Z0-9_]+)"/g), (m) => m[1]!);
      expect(literals.length, `${typeName} should have at least one literal`).toBeGreaterThan(0);
      return literals;
    };

    const allErrorCodes = [
      ...new Set([
        ...extractUnionLiterals("HostErrorCode"),
        ...extractUnionLiterals("ClientTransportErrorCode"),
      ]),
    ];

    const sentinel = "__RAW_ENGLISH_FALLBACK__";
    for (const locale of ["he", "en"] as const) {
      resetI18nForTests();
      if (locale === "en") {
        await setLocale("en", { persist: false });
      }
      const genericHome = t("we.homeDef");
      const genericRoom = t("we.roomDef");

      for (const code of allErrorCodes) {
        const resolved = localizeWireError(code, sentinel, "room");
        expect(resolved, `Error code ${code} fell back to raw text in ${locale} locale`).not.toBe(
          sentinel,
        );
        expect(
          resolved,
          `Error code ${code} fell back to generic home/room error in ${locale} locale`,
        ).not.toBe(genericHome);
        expect(
          resolved,
          `Error code ${code} fell back to generic home/room error in ${locale} locale`,
        ).not.toBe(genericRoom);
        expect(
          resolved.trim().length,
          `Error code ${code} resolved empty in ${locale}`,
        ).toBeGreaterThan(0);
      }
    }
  });
});
