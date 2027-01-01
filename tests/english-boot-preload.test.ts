// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  COUNTRY_DEFAULT_LOCALES_PLACEHOLDER,
  EN_BOOT_CHUNK_PLACEHOLDER,
  transformCountryDefaultLocalesHtml,
  transformEnglishBootPreloadHtml,
} from "../vite.config.ts";
import { getDefaultProductionBuildFixture } from "./viteBuildFixtures.ts";

const INDEX_HTML_PATH = resolve(import.meta.dirname, "..", "index.html");

function extractFirstInlineHeadScript(html: string): string {
  const headMatch = html.match(/<head[^>]*>([\s\S]*?)<\/head>/i);
  expect(headMatch?.[1]).toBeDefined();
  const scriptMatch = (headMatch?.[1] ?? "").match(/<script>([\s\S]*?)<\/script>/i);
  expect(scriptMatch?.[1]).toBeDefined();
  return scriptMatch?.[1] ?? "";
}

interface MockElement {
  tagName: string;
  attrs: Record<string, string>;
  setAttribute: (name: string, value: string) => void;
  getAttribute: (name: string) => string | null;
}

function runPrePaintScript(
  scriptSource: string,
  search: string,
  options?: { navigatorLanguage?: string; savedLocale?: string },
): {
  locale: string;
  dir: string;
  appendedLinks: MockElement[];
} {
  const appendedLinks: MockElement[] = [];
  const storage = new Map<string, string>();
  if (options?.savedLocale) {
    storage.set("namesis_ui_lang_v1", options.savedLocale);
  }
  const documentElement = { lang: "he", dir: "rtl" };
  const head = {
    appendChild(node: MockElement) {
      appendedLinks.push(node);
      return node;
    },
  };
  const doc = {
    documentElement,
    head,
    querySelector: () => null,
    getElementsByTagName: (tag: string) => (tag === "head" ? [head] : []),
    createElement(tag: string): MockElement {
      const attrs: Record<string, string> = {};
      return {
        tagName: tag.toLowerCase(),
        attrs,
        setAttribute(name: string, value: string) {
          attrs[name] = value;
        },
        getAttribute(name: string) {
          return Object.hasOwn(attrs, name) ? (attrs[name] ?? null) : null;
        },
      };
    },
  };
  const navLang = options?.navigatorLanguage ?? "he-IL";
  const sandboxWindow: Record<string, unknown> = {
    location: { search },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
    },
    navigator: {
      language: navLang,
      languages: [navLang],
    },
    document: doc,
  };
  sandboxWindow["window"] = sandboxWindow;

  vm.runInNewContext(scriptSource, sandboxWindow);

  return {
    locale: String(sandboxWindow["__NAMESIS_LOCALE__"] ?? ""),
    dir: documentElement.dir,
    appendedLinks,
  };
}

describe("conditional English boot modulepreload", () => {
  it("transforms the English boot chunk placeholder safely and clears invalid or empty paths", () => {
    const sourceHtml = readFileSync(INDEX_HTML_PATH, "utf8");
    expect(sourceHtml).toContain(EN_BOOT_CHUNK_PLACEHOLDER);

    const withChunk = transformEnglishBootPreloadHtml(sourceHtml, "/assets/en-AbCd1234.js");
    expect(withChunk).toContain('var enBootHref = "/assets/en-AbCd1234.js";');
    expect(withChunk).not.toContain(EN_BOOT_CHUNK_PLACEHOLDER);

    const withEmpty = transformEnglishBootPreloadHtml(sourceHtml, "");
    expect(withEmpty).toContain('var enBootHref = "";');

    const withUnsafe = transformEnglishBootPreloadHtml(sourceHtml, '"/assets/en.js";alert(1)');
    expect(withUnsafe).toContain('var enBootHref = "";');
  });

  it("injects country-to-default-locale map from SHARED_COUNTRIES and keeps a safe four-country fallback when unreplaced", () => {
    const sourceHtml = readFileSync(INDEX_HTML_PATH, "utf8");
    expect(sourceHtml).toContain(COUNTRY_DEFAULT_LOCALES_PLACEHOLDER);

    // Raw HTML with unreplaced placeholder still resolves GB and FR via the 4-country fallback
    const rawPrePaintScript = extractFirstInlineHeadScript(sourceHtml);
    for (const search of ["?country=GB", "?country=FR", "?c=GB", "?c=FR"]) {
      const result = runPrePaintScript(rawPrePaintScript, search);
      expect(result.locale).toBe("en");
      expect(result.dir).toBe("ltr");
      const manifestLink = result.appendedLinks.find(
        (link) => link.getAttribute("rel") === "manifest",
      );
      expect(manifestLink?.getAttribute("href")).toBe("/manifest.en.webmanifest");
    }

    // Adding a new country dynamically to the map updates pre-paint resolution automatically
    const transformed = transformCountryDefaultLocalesHtml(sourceHtml, {
      IL: { defaultLocale: "he" },
      US: { defaultLocale: "en" },
      GB: { defaultLocale: "en" },
      FR: { defaultLocale: "en" },
      CA: { defaultLocale: "en" },
      'BAD"': { defaultLocale: "en" },
      DE: { defaultLocale: "de" },
    });
    expect(transformed).not.toContain(COUNTRY_DEFAULT_LOCALES_PLACEHOLDER);
    expect(transformed).toContain('var countryLocalesRaw = "IL:he,US:en,GB:en,FR:en,CA:en";');

    const dynamicScript = extractFirstInlineHeadScript(
      transformEnglishBootPreloadHtml(transformed, "/assets/en-Test1234.js"),
    );
    const caResult = runPrePaintScript(dynamicScript, "?country=CA");
    expect(caResult.locale).toBe("en");
    expect(caResult.dir).toBe("ltr");
    expect(
      caResult.appendedLinks
        .find((link) => link.getAttribute("rel") === "manifest")
        ?.getAttribute("href"),
    ).toBe("/manifest.en.webmanifest");
    expect(
      caResult.appendedLinks
        .find((link) => link.getAttribute("rel") === "modulepreload")
        ?.getAttribute("href"),
    ).toBe("/assets/en-Test1234.js");

    const caShortResult = runPrePaintScript(dynamicScript, "?c=CA");
    expect(caShortResult.locale).toBe("en");
    expect(caShortResult.dir).toBe("ltr");
  });

  it("emits en-*.js path into pre-paint script without static modulepreload and injects runtime modulepreload only for English visitors", async () => {
    const fixture = await getDefaultProductionBuildFixture();

    const htmlAsset = fixture.assets.find((item) => item.fileName === "index.html");
    expect(htmlAsset).toBeDefined();
    const builtHtml = htmlAsset ? fixture.readText(htmlAsset.fileName) : "";

    const enCoreChunk = fixture.chunks.find(
      (item) =>
        !item.isEntry &&
        item.moduleIds.some((id) => id.replace(/\\/g, "/").endsWith("src/i18n/en.ts")),
    );
    expect(enCoreChunk).toBeDefined();
    const expectedHref = `/${enCoreChunk?.fileName ?? ""}`;

    // Built HTML must NOT contain a static <link rel="modulepreload"> for en-*.js
    const staticModulePreloads = builtHtml.match(/<link[^>]*rel="modulepreload"[^>]*>/g) ?? [];
    expect(staticModulePreloads.some((tag) => tag.includes(enCoreChunk?.fileName ?? "en-"))).toBe(
      false,
    );
    expect(builtHtml).not.toContain(EN_BOOT_CHUNK_PLACEHOLDER);
    expect(builtHtml).not.toContain(COUNTRY_DEFAULT_LOCALES_PLACEHOLDER);
    expect(builtHtml).toContain(`var enBootHref = "${expectedHref}";`);
    expect(builtHtml).toContain(
      'var countryLocalesRaw = "IL:he,US:en,GB:en,FR:en,CA:en,IE:en,CH:en,AT:en";',
    );

    const prePaintScript = extractFirstInlineHeadScript(builtHtml);

    // ?lang=en injects runtime <link rel="modulepreload" crossorigin> for en-*.js
    const enResult = runPrePaintScript(prePaintScript, "?lang=en");
    expect(enResult.locale).toBe("en");
    expect(enResult.dir).toBe("ltr");
    const enPreload = enResult.appendedLinks.find(
      (link) => link.getAttribute("rel") === "modulepreload",
    );
    expect(enPreload?.getAttribute("href")).toBe(expectedHref);
    expect(enPreload?.getAttribute("crossorigin")).toBe("");

    // ?country=US|GB|FR and ?c=US|GB|FR resolve to English LTR, select /manifest.en.webmanifest, and inject runtime modulepreload
    for (const search of [
      "?country=US",
      "?country=GB",
      "?country=FR",
      "?c=US",
      "?c=GB",
      "?c=FR",
      "?solo=K7M4P2&c=GB&r=5&m=classic&target=4200",
      "?solo=K7M4P2&c=FR&r=5&m=spicy&target=4200",
    ]) {
      const result = runPrePaintScript(prePaintScript, search);
      expect(result.locale, `Expected en locale for ${search}`).toBe("en");
      expect(result.dir, `Expected ltr dir for ${search}`).toBe("ltr");
      const manifestLink = result.appendedLinks.find(
        (link) => link.getAttribute("rel") === "manifest",
      );
      expect(manifestLink?.getAttribute("href"), `Expected EN manifest for ${search}`).toBe(
        "/manifest.en.webmanifest",
      );
      const preload = result.appendedLinks.find(
        (link) => link.getAttribute("rel") === "modulepreload",
      );
      expect(preload?.getAttribute("href"), `Expected EN modulepreload for ${search}`).toBe(
        expectedHref,
      );
      expect(preload?.getAttribute("crossorigin")).toBe("");
    }

    // ?country=IL takes precedence over ?c=GB and stays Hebrew RTL without preloading English
    for (const search of ["", "?country=IL", "?country=IL&c=GB"]) {
      const heResult = runPrePaintScript(prePaintScript, search);
      expect(heResult.locale, `Expected he locale for ${search || "/"}`).toBe("he");
      expect(heResult.dir, `Expected rtl dir for ${search || "/"}`).toBe("rtl");
      const manifestLink = heResult.appendedLinks.find(
        (link) => link.getAttribute("rel") === "manifest",
      );
      expect(manifestLink?.getAttribute("href")).toBe("/manifest.webmanifest");
      const hePreload = heResult.appendedLinks.find(
        (link) => link.getAttribute("rel") === "modulepreload",
      );
      expect(hePreload).toBeUndefined();
    }
  }, 60_000);
});
