// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { build } from "vite";
import { describe, expect, it } from "vitest";
import { EN_BOOT_CHUNK_PLACEHOLDER, transformEnglishBootPreloadHtml } from "../vite.config.ts";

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

  it("emits en-*.js path into pre-paint script without static modulepreload and injects runtime modulepreload only for English visitors", async () => {
    const result = await build({
      logLevel: "silent",
      build: {
        write: false,
      },
    });

    const outputs = Array.isArray(result)
      ? result.flatMap((item) => ("output" in item ? item.output : []))
      : "output" in result
        ? result.output
        : [];

    const htmlAsset = outputs.find(
      (item) => item.type === "asset" && item.fileName === "index.html",
    );
    expect(htmlAsset).toBeDefined();
    const builtHtml = htmlAsset && htmlAsset.type === "asset" ? String(htmlAsset.source) : "";

    const enCoreChunk = outputs.find(
      (item) =>
        item.type === "chunk" &&
        !item.isEntry &&
        Object.keys(item.modules).some((id) => id.replace(/\\/g, "/").endsWith("src/i18n/en.ts")),
    );
    expect(enCoreChunk).toBeDefined();
    const expectedHref = `/${enCoreChunk?.fileName ?? ""}`;

    // Built HTML must NOT contain a static <link rel="modulepreload"> for en-*.js
    const staticModulePreloads = builtHtml.match(/<link[^>]*rel="modulepreload"[^>]*>/g) ?? [];
    expect(staticModulePreloads.some((tag) => tag.includes(enCoreChunk?.fileName ?? "en-"))).toBe(
      false,
    );
    expect(builtHtml).not.toContain(EN_BOOT_CHUNK_PLACEHOLDER);
    expect(builtHtml).toContain(`var enBootHref = "${expectedHref}";`);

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

    // ?country=US resolves to English and injects runtime modulepreload
    const usResult = runPrePaintScript(prePaintScript, "?country=US");
    expect(usResult.locale).toBe("en");
    const usPreload = usResult.appendedLinks.find(
      (link) => link.getAttribute("rel") === "modulepreload",
    );
    expect(usPreload?.getAttribute("href")).toBe(expectedHref);
    expect(usPreload?.getAttribute("crossorigin")).toBe("");

    // Default Hebrew visitor MUST NEVER preload en-*.js
    const heResult = runPrePaintScript(prePaintScript, "");
    expect(heResult.locale).toBe("he");
    expect(heResult.dir).toBe("rtl");
    const hePreload = heResult.appendedLinks.find(
      (link) => link.getAttribute("rel") === "modulepreload",
    );
    expect(hePreload).toBeUndefined();
  });
});
