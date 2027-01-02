// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSocialPreviewCacheKey,
  buildSocialPreviewMetadata,
  compileSocialPreviewTemplate,
  DEFAULT_CANONICAL_ORIGIN,
  escapeHtml,
  hasDynamicSocialQuery,
  normalizeCanonicalOrigin,
  parseSocialQuery,
  renderSocialPreviewTemplate,
  resolveCanonicalOrigin,
  rewriteSocialPreviewHtml,
} from "./socialPreview.js";

const INDEX_HTML = readFileSync(resolve(import.meta.dirname, "..", "index.html"), "utf8");

function extractMetaContent(
  html: string,
  attrName: "property" | "name",
  attrValue: string,
): string {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `<meta\\s+[^>]*${attrName}=["']${escaped}["'][^>]*content=["']([^"']*)["'][^>]*>`,
    "i",
  );
  const match = html.match(pattern);
  expect(match?.[1], `Missing <meta ${attrName}="${attrValue}">`).toBeDefined();
  return match?.[1] ?? "";
}

function extractTitle(html: string): string {
  const match = html.match(/<title>([\s\S]*?)<\/title>/i);
  expect(match?.[1], "Missing <title>").toBeDefined();
  return match?.[1] ?? "";
}

function extractCanonicalHref(html: string): string {
  const match = html.match(/<link\s+[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["'][^>]*>/i);
  expect(match?.[1], 'Missing <link rel="canonical">').toBeDefined();
  return match?.[1] ?? "";
}

function extractManifestHref(html: string): string {
  const match = html.match(/<link\s+[^>]*rel=["']manifest["'][^>]*href=["']([^"']+)["'][^>]*>/i);
  expect(match?.[1], 'Missing <link rel="manifest">').toBeDefined();
  return match?.[1] ?? "";
}

function extractHtmlLangDir(html: string): { lang: string; dir: string } {
  const htmlTagMatch = html.match(/<html\s+([^>]*)>/i);
  expect(htmlTagMatch?.[1], "Missing <html> attributes").toBeDefined();
  const attrs = htmlTagMatch?.[1] ?? "";
  const langMatch = attrs.match(/\blang=["']([^"']+)["']/i);
  const dirMatch = attrs.match(/\bdir=["']([^"']+)["']/i);
  expect(langMatch?.[1], "Missing html lang attribute").toBeDefined();
  expect(dirMatch?.[1], "Missing html dir attribute").toBeDefined();
  return { lang: langMatch?.[1] ?? "", dir: dirMatch?.[1] ?? "" };
}

function extractJsonLdRaw(html: string): string {
  const match = html.match(
    /<script\s+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i,
  );
  expect(match?.[1], "Missing JSON-LD script").toBeDefined();
  return match?.[1] ?? "";
}

function extractJsonLd(html: string): Record<string, unknown> {
  return JSON.parse(extractJsonLdRaw(html)) as Record<string, unknown>;
}

describe("server/socialPreview", () => {
  const originalEnv = process.env["VITE_CANONICAL_ORIGIN"];

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env["VITE_CANONICAL_ORIGIN"];
    } else {
      process.env["VITE_CANONICAL_ORIGIN"] = originalEnv;
    }
  });

  describe("escapeHtml", () => {
    it("escapes all 5 HTML-sensitive characters", () => {
      expect(escapeHtml(`<&>"'`)).toBe("&lt;&amp;&gt;&quot;&#39;");
      expect(escapeHtml('Dana & "Friends" <script>')).toBe(
        "Dana &amp; &quot;Friends&quot; &lt;script&gt;",
      );
    });
  });

  describe("canonical origin resolution", () => {
    it("normalizes valid origins and rejects paths, queries, credentials, and non-http protocols", () => {
      expect(normalizeCanonicalOrigin("https://namesis.app/")).toBe("https://namesis.app");
      expect(normalizeCanonicalOrigin("http://localhost:8080")).toBe("http://localhost:8080");
      expect(normalizeCanonicalOrigin("https://namesis.app/sub")).toBeNull();
      expect(normalizeCanonicalOrigin("https://namesis.app?x=1")).toBeNull();
      expect(normalizeCanonicalOrigin("https://namesis.app#top")).toBeNull();
      expect(normalizeCanonicalOrigin("https://user:pass@namesis.app")).toBeNull();
      expect(normalizeCanonicalOrigin("javascript:alert(1)")).toBeNull();
      expect(normalizeCanonicalOrigin("")).toBeNull();
    });

    it("resolves from VITE_CANONICAL_ORIGIN, then HTML canonical link, then default", () => {
      const customHtml =
        '<html><head><link rel="canonical" href="https://built.example.com/" /></head></html>';

      process.env["VITE_CANONICAL_ORIGIN"] = "https://env.example.com/";
      expect(resolveCanonicalOrigin(customHtml)).toBe("https://env.example.com");

      delete process.env["VITE_CANONICAL_ORIGIN"];
      expect(resolveCanonicalOrigin(customHtml)).toBe("https://built.example.com");

      expect(resolveCanonicalOrigin("<html><head></head></html>")).toBe(DEFAULT_CANONICAL_ORIGIN);
    });
  });

  describe("parseSocialQuery", () => {
    it("parses valid Daily Challenge parameters with challenger name", () => {
      const parsed = parseSocialQuery(
        new URLSearchParams("daily=2026-05-01&c=us&target=420&by=  Dana   Cohen  "),
      );
      expect(parsed.daily).toEqual({
        dateKey: "2026-05-01",
        country: "US",
        targetScore: 420,
        challengerName: "Dana Cohen",
      });
    });

    it("truncates challenger name to 18 characters and rejects unsafe characters", () => {
      const long = parseSocialQuery(
        new URLSearchParams("daily=2026-05-01&c=US&target=420&by=ABCDEFGHIJKLMNOPQRSTUV"),
      );
      expect(long.daily?.challengerName).toBe("ABCDEFGHIJKLMNOPQR");

      for (const unsafe of ["<script>", '"><svg>', "O'Neil", "a\\b", "a`b", "bad\u0007name"]) {
        const params = new URLSearchParams({
          daily: "2026-05-01",
          c: "US",
          target: "420",
          by: unsafe,
        });
        expect(parseSocialQuery(params).daily).toBeNull();
      }
    });

    it("rejects invalid daily dates, countries, and out-of-range scores", () => {
      expect(
        parseSocialQuery(new URLSearchParams("daily=2026-02-30&c=US&target=420")).daily,
      ).toBeNull();
      expect(
        parseSocialQuery(new URLSearchParams("daily=2026-05-01&c=DE&target=420")).daily,
      ).toBeNull();
      expect(
        parseSocialQuery(new URLSearchParams("daily=2026-05-01&c=US&target=-1")).daily,
      ).toBeNull();
      expect(
        parseSocialQuery(new URLSearchParams("daily=2026-05-01&c=US&target=100001")).daily,
      ).toBeNull();
      expect(
        parseSocialQuery(new URLSearchParams("daily=2026-05-01&c=US&target=42.5")).daily,
      ).toBeNull();
    });

    it("validates room codes strictly (4-6 alphanumeric chars) and normalizes to uppercase", () => {
      expect(parseSocialQuery(new URLSearchParams("room=abcde")).roomCode).toBe("ABCDE");
      expect(parseSocialQuery(new URLSearchParams("room=a1b2")).roomCode).toBe("A1B2");
      expect(parseSocialQuery(new URLSearchParams("room=ABC")).roomCode).toBeNull();
      expect(parseSocialQuery(new URLSearchParams("room=ABCDEFG")).roomCode).toBeNull();
      expect(parseSocialQuery(new URLSearchParams("room=<script>")).roomCode).toBeNull();
      expect(parseSocialQuery(new URLSearchParams("room=AB-CD")).roomCode).toBeNull();
    });

    it("validates country and lang strictly and supports top-level ?c= fallback with ?country= precedence", () => {
      expect(parseSocialQuery(new URLSearchParams("country=us&lang=EN"))).toMatchObject({
        country: "US",
        lang: "en",
      });
      expect(parseSocialQuery(new URLSearchParams("country=il&lang=he"))).toMatchObject({
        country: "IL",
        lang: "he",
      });
      expect(parseSocialQuery(new URLSearchParams("c=gb"))).toMatchObject({
        country: "GB",
        lang: null,
      });
      expect(parseSocialQuery(new URLSearchParams("c=fr"))).toMatchObject({
        country: "FR",
        lang: null,
      });
      expect(parseSocialQuery(new URLSearchParams("country=IL&c=GB"))).toMatchObject({
        country: "IL",
      });
      expect(parseSocialQuery(new URLSearchParams("country=FR&c=US"))).toMatchObject({
        country: "FR",
      });
      expect(parseSocialQuery(new URLSearchParams("country=DE&lang=fr"))).toMatchObject({
        country: null,
        lang: null,
      });
    });

    it("parses valid Solo Challenge parameters and strictly rejects out-of-bounds or unsafe values", () => {
      expect(
        parseSocialQuery(
          new URLSearchParams("solo=k7m4p2&c=gb&r=5&m=CLASSIC&target=4200&by=  Dana   Cohen  "),
        ).solo,
      ).toEqual({
        seed: "K7M4P2",
        country: "GB",
        roundsCount: 5,
        constraintMode: "classic",
        targetScore: 4200,
        challengerName: "Dana Cohen",
      });

      expect(
        parseSocialQuery(new URLSearchParams("solo=ABCD1234&c=FR&r=3&m=spicy&target=0")).solo,
      ).toEqual({
        seed: "ABCD1234",
        country: "FR",
        roundsCount: 3,
        constraintMode: "spicy",
        targetScore: 0,
      });

      expect(
        parseSocialQuery(
          new URLSearchParams(
            "solo=123456789012&c=US&r=7&m=none&target=100000&by=ABCDEFGHIJKLMNOPQRSTUV",
          ),
        ).solo,
      ).toEqual({
        seed: "123456789012",
        country: "US",
        roundsCount: 7,
        constraintMode: "none",
        targetScore: 100_000,
        challengerName: "ABCDEFGHIJKLMNOPQR",
      });

      for (const invalidQuery of [
        "solo=ABC&c=US&r=5&m=classic&target=4200",
        "solo=ABCDEFGHIJKLM&c=US&r=5&m=classic&target=4200",
        "solo=AB-CD&c=US&r=5&m=classic&target=4200",
        "solo=K7M4P2&c=DE&r=5&m=classic&target=4200",
        "solo=K7M4P2&c=US&r=4&m=classic&target=4200",
        "solo=K7M4P2&c=US&r=5&m=custom&target=4200",
        "solo=K7M4P2&c=US&r=5&m=classic&target=-1",
        "solo=K7M4P2&c=US&r=5&m=classic&target=100001",
        "solo=K7M4P2&c=US&r=5&m=classic&target=42.5",
        "solo=K7M4P2&c=US&r=5&m=classic&target=4200&by=<script>",
      ]) {
        expect(
          parseSocialQuery(new URLSearchParams(invalidQuery)).solo,
          `Expected null solo for ${invalidQuery}`,
        ).toBeNull();
      }
    });

    it("parses valid ?preset= queries with 17-bit mask popcount, country, and 24-char safe name", () => {
      expect(
        parseSocialQuery(new URLSearchParams("preset=001F&c=us&n=  Classic   Mix  ")).preset,
      ).toEqual({
        maskHex: "1f",
        country: "US",
        ruleCount: 5,
        name: "Classic Mix",
      });

      expect(parseSocialQuery(new URLSearchParams("preset=1ffff&c=IL")).preset).toEqual({
        maskHex: "1ffff",
        country: "IL",
        ruleCount: 17,
      });

      const truncated = parseSocialQuery(
        new URLSearchParams("preset=7&c=IL&n=ABCDEFGHIJKLMNOPQRSTUVWXYZ1234"),
      );
      expect(truncated.preset).toEqual({
        maskHex: "7",
        country: "IL",
        ruleCount: 3,
        name: "ABCDEFGHIJKLMNOPQRSTUVWX",
      });
    });

    it("rejects invalid preset bitmasks, missing/invalid countries, and unsafe preset names", () => {
      expect(parseSocialQuery(new URLSearchParams("preset=0&c=US")).preset).toBeNull();
      expect(parseSocialQuery(new URLSearchParams("preset=20000&c=US")).preset).toBeNull();
      expect(parseSocialQuery(new URLSearchParams("preset=zzzz&c=US")).preset).toBeNull();
      expect(parseSocialQuery(new URLSearchParams("preset=1f")).preset).toBeNull();
      expect(parseSocialQuery(new URLSearchParams("preset=1f&c=DE")).preset).toBeNull();

      for (const unsafe of ["<script>", '"><svg>', "O'Neil", "a\\b", "a`b", "bad\u0007name"]) {
        const params = new URLSearchParams({
          preset: "1f",
          c: "US",
          n: unsafe,
        });
        expect(parseSocialQuery(params).preset).toBeNull();
      }
    });
  });

  describe("rewriteSocialPreviewHtml", () => {
    it("preserves default index.html byte-for-byte when no query parameters are present", () => {
      const output = rewriteSocialPreviewHtml(INDEX_HTML, new URLSearchParams());
      expect(output).toBe(INDEX_HTML);
    });

    it("rewrites US Daily Challenge metadata with score, challenger, English image, and root canonical", () => {
      const output = rewriteSocialPreviewHtml(
        INDEX_HTML,
        new URLSearchParams("daily=2026-05-01&c=US&target=420&by=Dana"),
      );

      const title = extractTitle(output);
      expect(title).toContain("420");
      expect(title).toContain("Dana");
      expect(title).toContain("2026-05-01");

      const desc = extractMetaContent(output, "name", "description");
      expect(desc).toContain("420");
      expect(desc).toContain("Dana");

      expect(extractHtmlLangDir(output)).toEqual({ lang: "en", dir: "ltr" });
      expect(extractCanonicalHref(output)).toBe(`${DEFAULT_CANONICAL_ORIGIN}/`);
      expect(extractMetaContent(output, "property", "og:locale")).toBe("en_US");
      expect(extractMetaContent(output, "property", "og:locale:alternate")).toBe("he_IL");
      expect(extractMetaContent(output, "property", "og:title")).toBe(title);
      expect(extractMetaContent(output, "property", "og:description")).toBe(desc);
      expect(extractMetaContent(output, "property", "og:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
      );
      expect(extractMetaContent(output, "property", "og:image:secure_url")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
      );
      expect(extractMetaContent(output, "name", "twitter:title")).toBe(title);
      expect(extractMetaContent(output, "name", "twitter:description")).toBe(desc);
      expect(extractMetaContent(output, "name", "twitter:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
      );
      expect(extractMetaContent(output, "property", "og:url")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/?daily=2026-05-01&amp;c=US&amp;target=420&amp;by=Dana`,
      );

      const jsonLd = extractJsonLd(output);
      expect(jsonLd["url"]).toBe(`${DEFAULT_CANONICAL_ORIGIN}/`);
      expect(jsonLd["image"]).toBe(`${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`);
      expect(jsonLd["description"]).toBe(desc);
      expect(jsonLd["inLanguage"]).toBe("en");
    });

    it("rewrites IL Daily Challenge metadata in Hebrew by default and honors ?lang=en override", () => {
      const heOut = rewriteSocialPreviewHtml(
        INDEX_HTML,
        new URLSearchParams("daily=2026-05-01&c=IL&target=350"),
      );
      expect(extractHtmlLangDir(heOut)).toEqual({ lang: "he", dir: "rtl" });
      expect(extractMetaContent(heOut, "property", "og:locale")).toBe("he_IL");
      expect(extractMetaContent(heOut, "property", "og:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg`,
      );
      expect(extractTitle(heOut)).toContain("350");
      expect(extractJsonLd(heOut)["inLanguage"]).toBe("he");

      const enOut = rewriteSocialPreviewHtml(
        INDEX_HTML,
        new URLSearchParams("daily=2026-05-01&c=IL&target=350&lang=en"),
      );
      expect(extractHtmlLangDir(enOut)).toEqual({ lang: "en", dir: "ltr" });
      expect(extractMetaContent(enOut, "property", "og:locale")).toBe("en_US");
      expect(extractMetaContent(enOut, "property", "og:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
      );
      expect(extractTitle(enOut)).toContain("350");
      expect(extractJsonLd(enOut)["inLanguage"]).toBe("en");
    });

    it("rewrites room invite metadata with room code while keeping root canonical", () => {
      const output = rewriteSocialPreviewHtml(INDEX_HTML, new URLSearchParams("room=abcde"));

      expect(extractHtmlLangDir(output)).toEqual({ lang: "he", dir: "rtl" });
      expect(extractTitle(output)).toContain("ABCDE");
      expect(extractMetaContent(output, "property", "og:title")).toContain("ABCDE");
      expect(extractMetaContent(output, "name", "twitter:title")).toContain("ABCDE");
      expect(extractMetaContent(output, "property", "og:description")).toContain("ABCDE");
      expect(extractCanonicalHref(output)).toBe(`${DEFAULT_CANONICAL_ORIGIN}/`);
      expect(extractMetaContent(output, "property", "og:url")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/?room=ABCDE`,
      );
      expect(extractMetaContent(output, "property", "og:locale")).toBe("he_IL");
      expect(extractMetaContent(output, "property", "og:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg`,
      );
      expect(extractJsonLd(output)["inLanguage"]).toBe("he");

      const enRoom = rewriteSocialPreviewHtml(
        INDEX_HTML,
        new URLSearchParams("room=ABCDE&lang=en"),
      );
      expect(extractHtmlLangDir(enRoom)).toEqual({ lang: "en", dir: "ltr" });
      expect(extractMetaContent(enRoom, "property", "og:locale")).toBe("en_US");
      expect(extractMetaContent(enRoom, "property", "og:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
      );
      expect(extractCanonicalHref(enRoom)).toBe(`${DEFAULT_CANONICAL_ORIGIN}/`);
      expect(extractJsonLd(enRoom)["inLanguage"]).toBe("en");
    });

    it("consolidates localized canonicals to / and /?lang=en while syncing html lang/dir, og:url, and JSON-LD", () => {
      const langOut = rewriteSocialPreviewHtml(INDEX_HTML, new URLSearchParams("lang=en"));
      expect(extractHtmlLangDir(langOut)).toEqual({ lang: "en", dir: "ltr" });
      expect(extractCanonicalHref(langOut)).toBe(`${DEFAULT_CANONICAL_ORIGIN}/?lang=en`);
      expect(extractMetaContent(langOut, "property", "og:url")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/?lang=en`,
      );
      expect(extractMetaContent(langOut, "property", "og:locale")).toBe("en_US");
      expect(extractMetaContent(langOut, "property", "og:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
      );
      expect(extractMetaContent(langOut, "name", "twitter:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
      );
      expect(extractTitle(langOut)).toContain("Namesis");
      const langJsonLd = extractJsonLd(langOut);
      expect(langJsonLd["url"]).toBe(`${DEFAULT_CANONICAL_ORIGIN}/?lang=en`);
      expect(langJsonLd["image"]).toBe(`${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`);
      expect(langJsonLd["description"]).toBe(extractMetaContent(langOut, "name", "description"));
      expect(langJsonLd["inLanguage"]).toBe("en");

      const countryOut = rewriteSocialPreviewHtml(INDEX_HTML, new URLSearchParams("country=US"));
      expect(extractHtmlLangDir(countryOut)).toEqual({ lang: "en", dir: "ltr" });
      expect(extractCanonicalHref(countryOut)).toBe(`${DEFAULT_CANONICAL_ORIGIN}/?lang=en`);
      expect(extractMetaContent(countryOut, "property", "og:url")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/?country=US`,
      );
      expect(extractMetaContent(countryOut, "property", "og:locale")).toBe("en_US");
      expect(extractMetaContent(countryOut, "property", "og:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
      );
      expect(extractTitle(countryOut)).toContain("U.S.");
      expect(extractMetaContent(countryOut, "property", "og:description")).toContain("U.S. SSA");
      const countryJsonLd = extractJsonLd(countryOut);
      expect(countryJsonLd["url"]).toBe(`${DEFAULT_CANONICAL_ORIGIN}/?lang=en`);
      expect(countryJsonLd["image"]).toBe(`${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`);
      expect(countryJsonLd["description"]).toBe(
        extractMetaContent(countryOut, "name", "description"),
      );
      expect(countryJsonLd["inLanguage"]).toBe("en");

      const countryEnOut = rewriteSocialPreviewHtml(
        INDEX_HTML,
        new URLSearchParams("country=US&lang=en"),
      );
      expect(extractHtmlLangDir(countryEnOut)).toEqual({ lang: "en", dir: "ltr" });
      expect(extractManifestHref(countryEnOut)).toBe("/manifest.en.webmanifest");
      expect(extractCanonicalHref(countryEnOut)).toBe(`${DEFAULT_CANONICAL_ORIGIN}/?lang=en`);
      expect(extractMetaContent(countryEnOut, "property", "og:url")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/?country=US&amp;lang=en`,
      );
      expect(extractJsonLd(countryEnOut)["url"]).toBe(`${DEFAULT_CANONICAL_ORIGIN}/?lang=en`);
      expect(extractJsonLd(countryEnOut)["inLanguage"]).toBe("en");

      const countryHeOut = rewriteSocialPreviewHtml(
        INDEX_HTML,
        new URLSearchParams("country=US&lang=he"),
      );
      expect(extractHtmlLangDir(countryHeOut)).toEqual({ lang: "he", dir: "rtl" });
      expect(extractManifestHref(countryHeOut)).toBe("/manifest.webmanifest");
      expect(extractCanonicalHref(countryHeOut)).toBe(`${DEFAULT_CANONICAL_ORIGIN}/`);
      expect(extractMetaContent(countryHeOut, "property", "og:url")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/?country=US&amp;lang=he`,
      );
      expect(extractMetaContent(countryHeOut, "property", "og:locale")).toBe("he_IL");
      expect(extractMetaContent(countryHeOut, "property", "og:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg`,
      );
      expect(extractTitle(countryHeOut)).toContain("מאגר ארה״ב");
      const countryHeJsonLd = extractJsonLd(countryHeOut);
      expect(countryHeJsonLd["url"]).toBe(`${DEFAULT_CANONICAL_ORIGIN}/`);
      expect(countryHeJsonLd["image"]).toBe(`${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg`);
      expect(countryHeJsonLd["description"]).toBe(
        extractMetaContent(countryHeOut, "name", "description"),
      );
      expect(countryHeJsonLd["inLanguage"]).toBe("he");
    });

    it("ignores XSS payloads and invalid query params, returning default HTML untouched", () => {
      const xssOut = rewriteSocialPreviewHtml(
        INDEX_HTML,
        new URLSearchParams('room=<script>alert(1)</script>&by="><svg onload=alert(1)>'),
      );
      expect(xssOut).toBe(INDEX_HTML);
      expect(xssOut).not.toContain("<script>alert(1)</script>");
      expect(xssOut).not.toContain("<svg onload");
    });

    it("safely escapes ampersands and dollar replacement tokens in valid challenger names", () => {
      const output = rewriteSocialPreviewHtml(
        INDEX_HTML,
        new URLSearchParams({
          daily: "2026-05-01",
          c: "US",
          target: "500",
          by: "A&B $& $1",
        }),
      );
      const title = extractTitle(output);
      expect(title).toContain("A&amp;B $&amp; $1");
      expect(title).not.toContain("<title>");
      const rawJsonLd = extractJsonLdRaw(output);
      expect(rawJsonLd).not.toContain("&");
      expect(rawJsonLd).not.toContain("<");
      expect(extractJsonLd(output)["description"]).toContain("A&B $& $1");
    });

    it("rewrites US named ?preset= metadata in English with pack name, rule count, og-image-en.jpg, and root canonical", () => {
      const output = rewriteSocialPreviewHtml(
        INDEX_HTML,
        new URLSearchParams("preset=1f&c=US&n=Classic+Mix"),
      );

      const title = extractTitle(output);
      expect(title).toContain("Classic Mix");
      expect(title).toContain("5 rules");
      expect(title).toContain("U.S.");

      const desc = extractMetaContent(output, "name", "description");
      expect(desc).toContain("Classic Mix");
      expect(desc).toContain("5 rules");
      expect(desc).toContain("U.S.");

      expect(extractHtmlLangDir(output)).toEqual({ lang: "en", dir: "ltr" });
      expect(extractManifestHref(output)).toBe("/manifest.en.webmanifest");
      expect(extractCanonicalHref(output)).toBe(`${DEFAULT_CANONICAL_ORIGIN}/`);
      expect(extractMetaContent(output, "property", "og:locale")).toBe("en_US");
      expect(extractMetaContent(output, "property", "og:locale:alternate")).toBe("he_IL");
      expect(extractMetaContent(output, "property", "og:title")).toBe(title);
      expect(extractMetaContent(output, "property", "og:description")).toBe(desc);
      expect(extractMetaContent(output, "property", "og:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
      );
      expect(extractMetaContent(output, "property", "og:image:secure_url")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
      );
      expect(extractMetaContent(output, "name", "twitter:title")).toBe(title);
      expect(extractMetaContent(output, "name", "twitter:description")).toBe(desc);
      expect(extractMetaContent(output, "name", "twitter:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
      );
      expect(extractMetaContent(output, "property", "og:url")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/?preset=1f&amp;c=US&amp;n=Classic+Mix`,
      );

      const jsonLd = extractJsonLd(output);
      expect(jsonLd["url"]).toBe(`${DEFAULT_CANONICAL_ORIGIN}/`);
      expect(jsonLd["image"]).toBe(`${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`);
      expect(jsonLd["description"]).toContain("Classic Mix");
      expect(jsonLd["description"]).toContain("5 rules");
      expect(jsonLd["inLanguage"]).toBe("en");
    });

    it("rewrites IL ?preset= metadata in Hebrew by default and honors lang=en / lang=he overrides", () => {
      const heOut = rewriteSocialPreviewHtml(INDEX_HTML, new URLSearchParams("preset=7&c=IL"));
      expect(extractHtmlLangDir(heOut)).toEqual({ lang: "he", dir: "rtl" });
      expect(extractManifestHref(heOut)).toBe("/manifest.webmanifest");
      expect(extractMetaContent(heOut, "property", "og:locale")).toBe("he_IL");
      expect(extractMetaContent(heOut, "property", "og:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg`,
      );
      expect(extractTitle(heOut)).toContain("3 חוקים");
      expect(extractTitle(heOut)).toContain("ישראל");
      expect(extractCanonicalHref(heOut)).toBe(`${DEFAULT_CANONICAL_ORIGIN}/`);
      expect(extractMetaContent(heOut, "property", "og:url")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/?preset=7&amp;c=IL`,
      );
      expect(extractJsonLd(heOut)["inLanguage"]).toBe("he");

      const ilEnOut = rewriteSocialPreviewHtml(
        INDEX_HTML,
        new URLSearchParams("preset=1&c=IL&lang=en"),
      );
      expect(extractHtmlLangDir(ilEnOut)).toEqual({ lang: "en", dir: "ltr" });
      expect(extractManifestHref(ilEnOut)).toBe("/manifest.en.webmanifest");
      expect(extractMetaContent(ilEnOut, "property", "og:locale")).toBe("en_US");
      expect(extractMetaContent(ilEnOut, "property", "og:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
      );
      expect(extractTitle(ilEnOut)).toContain("1 rule");
      expect(extractTitle(ilEnOut)).toContain("Israeli");

      const usHeOut = rewriteSocialPreviewHtml(
        INDEX_HTML,
        new URLSearchParams("preset=1&c=US&lang=he"),
      );
      expect(extractHtmlLangDir(usHeOut)).toEqual({ lang: "he", dir: "rtl" });
      expect(extractManifestHref(usHeOut)).toBe("/manifest.webmanifest");
      expect(extractMetaContent(usHeOut, "property", "og:locale")).toBe("he_IL");
      expect(extractMetaContent(usHeOut, "property", "og:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg`,
      );
      expect(extractTitle(usHeOut)).toContain("חוק אחד");
      expect(extractTitle(usHeOut)).toContain("ארה״ב");
    });

    it("falls back to untouched static HTML for invalid preset queries and escapes valid preset names", () => {
      for (const query of [
        "preset=0&c=US",
        "preset=20000&c=US",
        "preset=1f",
        "preset=1f&c=DE",
        "preset=1f&c=US&n=<script>alert(1)</script>",
      ]) {
        expect(rewriteSocialPreviewHtml(INDEX_HTML, new URLSearchParams(query))).toBe(INDEX_HTML);
      }

      const escapedOut = rewriteSocialPreviewHtml(
        INDEX_HTML,
        new URLSearchParams({
          preset: "1f",
          c: "US",
          n: "R&D $& Mix",
        }),
      );
      expect(extractTitle(escapedOut)).toContain("R&amp;D $&amp; Mix");
      const rawJsonLd = extractJsonLdRaw(escapedOut);
      expect(rawJsonLd).not.toContain("&");
      expect(extractJsonLd(escapedOut)["description"]).toContain("R&D $& Mix");
    });

    it("rewrites <link rel=manifest> to /manifest.en.webmanifest for English previews (?lang=en, ?country=US, ?daily=...&c=US, ?room=...&country=US) and preserves /manifest.webmanifest for Hebrew", () => {
      const manifestLinkGlobalPattern = /<link\s+[^>]*rel=["']manifest["'][^>]*>/gi;

      for (const query of [
        "lang=en",
        "country=US",
        "daily=2026-05-01&c=US&target=420",
        "room=ABCDE&country=US",
      ]) {
        const out = rewriteSocialPreviewHtml(INDEX_HTML, new URLSearchParams(query));
        expect(extractHtmlLangDir(out)).toEqual({ lang: "en", dir: "ltr" });
        expect(extractManifestHref(out)).toBe("/manifest.en.webmanifest");
        expect(out.match(manifestLinkGlobalPattern)).toHaveLength(1);
        expect(out).toMatch(
          /<noscript>\s*<link\s+rel=["']manifest["']\s+href=["']\/manifest\.en\.webmanifest["']\s*\/?>\s*<\/noscript>/i,
        );
      }

      for (const query of [
        "daily=2026-05-01&c=IL&target=420",
        "daily=2026-05-01&c=US&target=420&lang=he",
        "room=ABCDE",
      ]) {
        const out = rewriteSocialPreviewHtml(INDEX_HTML, new URLSearchParams(query));
        expect(extractHtmlLangDir(out)).toEqual({ lang: "he", dir: "rtl" });
        expect(extractManifestHref(out)).toBe("/manifest.webmanifest");
        expect(out.match(manifestLinkGlobalPattern)).toHaveLength(1);
        expect(out).toMatch(
          /<noscript>\s*<link\s+rel=["']manifest["']\s+href=["']\/manifest\.webmanifest["']\s*\/?>\s*<\/noscript>/i,
        );
      }
    });

    it("returns null metadata for default root/he/IL-only params", () => {
      expect(
        buildSocialPreviewMetadata(new URLSearchParams(), DEFAULT_CANONICAL_ORIGIN),
      ).toBeNull();
      expect(
        buildSocialPreviewMetadata(new URLSearchParams("lang=he"), DEFAULT_CANONICAL_ORIGIN),
      ).toBeNull();
      expect(
        buildSocialPreviewMetadata(new URLSearchParams("country=IL"), DEFAULT_CANONICAL_ORIGIN),
      ).toBeNull();
    });

    it("rewrites US, UK, and France Solo Challenge links in English even without &lang=en", () => {
      for (const { country, label } of [
        { country: "US", label: "U.S." },
        { country: "GB", label: "UK" },
        { country: "FR", label: "French" },
      ]) {
        const out = rewriteSocialPreviewHtml(
          INDEX_HTML,
          new URLSearchParams(`solo=K7M4P2&c=${country}&r=5&m=classic&target=4200&by=Maya`),
        );
        expect(extractHtmlLangDir(out)).toEqual({ lang: "en", dir: "ltr" });
        expect(extractManifestHref(out)).toBe("/manifest.en.webmanifest");
        expect(extractCanonicalHref(out)).toBe(`${DEFAULT_CANONICAL_ORIGIN}/`);
        expect(extractTitle(out)).toContain("Solo Challenge");
        expect(extractTitle(out)).toContain("Maya");
        expect(extractTitle(out)).toContain("4200");
        const desc = extractMetaContent(out, "name", "description");
        expect(desc).toContain(label);
        expect(desc).toContain("5-round");
        expect(desc).toContain("Classic");
        expect(desc).toContain("4200");
        expect(extractMetaContent(out, "property", "og:url")).toBe(
          `${DEFAULT_CANONICAL_ORIGIN}/?solo=K7M4P2&amp;c=${country}&amp;r=5&amp;m=classic&amp;target=4200&amp;by=Maya`,
        );
        expect(extractMetaContent(out, "property", "og:image")).toBe(
          `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
        );
        const jsonLd = extractJsonLd(out);
        expect(jsonLd["inLanguage"]).toBe("en");
        expect(jsonLd["alternateName"]).toBe("Namesis — The Rare Names Party Game");
      }

      // Hebrew Solo Challenge default for IL and explicit lang=en override
      const ilHe = rewriteSocialPreviewHtml(
        INDEX_HTML,
        new URLSearchParams("solo=K7M4P2&c=IL&r=3&m=spicy&target=1900"),
      );
      expect(extractHtmlLangDir(ilHe)).toEqual({ lang: "he", dir: "rtl" });
      expect(extractManifestHref(ilHe)).toBe("/manifest.webmanifest");
      expect(extractTitle(ilHe)).toContain("אתגר סולו");
      expect(extractTitle(ilHe)).toContain("1900");
      expect(extractMetaContent(ilHe, "name", "description")).toContain("3 סיבובים");
      expect(extractMetaContent(ilHe, "name", "description")).toContain("ישראל");
      expect(extractJsonLd(ilHe)["alternateName"]).toBe("Namesis — משחק השמות הנדירים");

      // Invalid solo query returns static HTML untouched (does not leak c=US as country home)
      expect(
        rewriteSocialPreviewHtml(
          INDEX_HTML,
          new URLSearchParams("solo=BAD!&c=US&r=5&m=classic&target=4200"),
        ),
      ).toBe(INDEX_HTML);
    });

    it("emits eight-registry English image alt text, English JSON-LD alternateName, and eight-registry static copy", () => {
      const enOut = rewriteSocialPreviewHtml(INDEX_HTML, new URLSearchParams("c=GB"));
      expect(extractHtmlLangDir(enOut)).toEqual({ lang: "en", dir: "ltr" });
      expect(extractTitle(enOut)).toContain("UK");
      expect(extractMetaContent(enOut, "property", "og:url")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/?country=GB`,
      );

      for (const alt of [
        extractMetaContent(enOut, "property", "og:image:alt"),
        extractMetaContent(enOut, "name", "twitter:image:alt"),
      ]) {
        expect(alt).toContain("Israeli CBS");
        expect(alt).toContain("U.S. SSA");
        expect(alt).toContain("UK ONS");
        expect(alt).toContain("France INSEE");
        expect(alt).toContain("Statistics Canada");
        expect(alt).toContain("CSO Ireland");
        expect(alt).toContain("Swiss BFS");
        expect(alt).toContain("Statistik Austria");
      }

      expect(extractJsonLd(enOut)["alternateName"]).toBe("Namesis — The Rare Names Party Game");

      // Static overview and <noscript> sections in index.html list all eight official registries
      expect(INDEX_HTML).toContain("UK Office for National Statistics (ONS)");
      expect(INDEX_HTML).toContain("INSEE");
      expect(INDEX_HTML).toContain("UK ONS");
      expect(INDEX_HTML).toContain("France INSEE");
      expect(INDEX_HTML).toContain("Statistics Canada");
      expect(INDEX_HTML).toContain("CSO Ireland");
      expect(INDEX_HTML).toContain("Swiss BFS");
      expect(INDEX_HTML).toContain("Statistik Austria");
    });
  });

  describe("pre-compiled template slots and canonical cache keys", () => {
    it("identifies dynamic social queries accurately via hasDynamicSocialQuery", () => {
      expect(hasDynamicSocialQuery(parseSocialQuery(new URLSearchParams()))).toBe(false);
      expect(hasDynamicSocialQuery(parseSocialQuery(new URLSearchParams("lang=he")))).toBe(false);
      expect(hasDynamicSocialQuery(parseSocialQuery(new URLSearchParams("country=IL")))).toBe(
        false,
      );
      expect(hasDynamicSocialQuery(parseSocialQuery(new URLSearchParams("utm_source=x")))).toBe(
        false,
      );

      expect(hasDynamicSocialQuery(parseSocialQuery(new URLSearchParams("lang=en")))).toBe(true);
      expect(hasDynamicSocialQuery(parseSocialQuery(new URLSearchParams("country=US")))).toBe(true);
      expect(hasDynamicSocialQuery(parseSocialQuery(new URLSearchParams("room=ABCD")))).toBe(true);
      expect(
        hasDynamicSocialQuery(
          parseSocialQuery(new URLSearchParams("daily=2026-05-01&c=US&target=420")),
        ),
      ).toBe(true);
      expect(hasDynamicSocialQuery(parseSocialQuery(new URLSearchParams("preset=1f&c=IL")))).toBe(
        true,
      );
      expect(
        hasDynamicSocialQuery(
          parseSocialQuery(new URLSearchParams("solo=K7M4P2&c=GB&r=5&m=classic&target=4200")),
        ),
      ).toBe(true);
      expect(hasDynamicSocialQuery(parseSocialQuery(new URLSearchParams("c=GB")))).toBe(true);
      expect(hasDynamicSocialQuery(parseSocialQuery(new URLSearchParams("c=FR")))).toBe(true);
      expect(hasDynamicSocialQuery(parseSocialQuery(new URLSearchParams("country=IL&c=GB")))).toBe(
        false,
      );
    });

    it("normalizes canonical cache keys across noise params, parameter order, and case/whitespace", () => {
      const origin = DEFAULT_CANONICAL_ORIGIN;

      expect(
        buildSocialPreviewCacheKey(
          parseSocialQuery(new URLSearchParams("lang=en&utm_source=a&fbclid=123")),
          origin,
        ),
      ).toBe(
        buildSocialPreviewCacheKey(
          parseSocialQuery(new URLSearchParams("utm_source=b&lang=EN")),
          origin,
        ),
      );

      expect(
        buildSocialPreviewCacheKey(
          parseSocialQuery(new URLSearchParams("country=us&lang=en")),
          origin,
        ),
      ).toBe(
        buildSocialPreviewCacheKey(
          parseSocialQuery(new URLSearchParams("lang=en&country=US")),
          origin,
        ),
      );

      expect(
        buildSocialPreviewCacheKey(
          parseSocialQuery(new URLSearchParams("room=abcd&utm_medium=share")),
          origin,
        ),
      ).toBe(
        buildSocialPreviewCacheKey(parseSocialQuery(new URLSearchParams("room=ABCD")), origin),
      );

      expect(
        buildSocialPreviewCacheKey(
          parseSocialQuery(new URLSearchParams("daily=2026-05-01&c=us&target=420&by=  Dana  ")),
          origin,
        ),
      ).toBe(
        buildSocialPreviewCacheKey(
          parseSocialQuery(new URLSearchParams("target=420&by=Dana&c=US&daily=2026-05-01")),
          origin,
        ),
      );

      // Distinct origins or parameters produce distinct cache keys
      expect(
        buildSocialPreviewCacheKey(
          parseSocialQuery(new URLSearchParams("lang=en")),
          "https://namesis.app",
        ),
      ).not.toBe(
        buildSocialPreviewCacheKey(parseSocialQuery(new URLSearchParams("lang=en")), origin),
      );
      expect(
        buildSocialPreviewCacheKey(parseSocialQuery(new URLSearchParams("room=AAAA")), origin),
      ).not.toBe(
        buildSocialPreviewCacheKey(parseSocialQuery(new URLSearchParams("room=BBBB")), origin),
      );
      expect(
        buildSocialPreviewCacheKey(
          parseSocialQuery(
            new URLSearchParams("solo=k7m4p2&c=gb&r=5&m=CLASSIC&target=4200&by=  Maya  "),
          ),
          origin,
        ),
      ).toBe(
        buildSocialPreviewCacheKey(
          parseSocialQuery(
            new URLSearchParams("target=4200&by=Maya&m=classic&r=5&c=GB&solo=K7M4P2&utm_source=x"),
          ),
          origin,
        ),
      );

      expect(
        buildSocialPreviewCacheKey(parseSocialQuery(new URLSearchParams("lang=he")), origin),
      ).toBeNull();
    });

    it("renders pre-compiled index.html identically to rewriteSocialPreviewHtml across all query variants", () => {
      const compiled = compileSocialPreviewTemplate(INDEX_HTML);
      expect(compiled.canonicalOrigin).toBe(DEFAULT_CANONICAL_ORIGIN);

      const queries = [
        "daily=2026-05-01&c=US&target=420&by=A%26B+%24%26+%241",
        "daily=2026-05-01&c=IL&target=350",
        "daily=2026-05-01&c=IL&target=350&lang=en",
        "solo=K7M4P2&c=GB&r=5&m=classic&target=4200&by=Maya",
        "solo=K7M4P2&c=IL&r=3&m=spicy&target=1900",
        "c=GB",
        "c=FR",
        "preset=1f&c=US&n=Classic+Mix",
        "preset=7&c=IL",
        "preset=1&c=US&lang=he",
        "room=abcde",
        "room=ABCDE&lang=en",
        "lang=en",
        "country=US",
        "country=US&lang=en",
        "country=US&lang=he",
        "lang=he",
        "",
      ];

      for (const queryString of queries) {
        const params = new URLSearchParams(queryString);
        const expected = rewriteSocialPreviewHtml(INDEX_HTML, params);
        const rendered = renderSocialPreviewTemplate(compiled, parseSocialQuery(params));
        expect(rendered).toBe(expected);
      }
    });

    it("falls back to inserting missing head tags before </head> for minimal fixtures and preserves malformed JSON-LD", () => {
      const minimalFixture =
        '<!DOCTYPE html><html><head><title>Minimal</title><script type="application/ld+json">{bad json</script></head><body>Hi</body></html>';
      const compiled = compileSocialPreviewTemplate(minimalFixture);

      const enHtml = renderSocialPreviewTemplate(
        compiled,
        parseSocialQuery(new URLSearchParams("room=ABCD&lang=en")),
      );
      expect(extractHtmlLangDir(enHtml)).toEqual({ lang: "en", dir: "ltr" });
      expect(extractTitle(enHtml)).toContain("ABCD");
      expect(extractManifestHref(enHtml)).toBe("/manifest.en.webmanifest");
      expect(extractCanonicalHref(enHtml)).toBe(`${DEFAULT_CANONICAL_ORIGIN}/`);
      expect(extractMetaContent(enHtml, "property", "og:title")).toContain("ABCD");
      expect(extractMetaContent(enHtml, "name", "twitter:title")).toContain("ABCD");
      expect(enHtml).toContain('<script type="application/ld+json">{bad json</script>');

      // Hebrew preview does not inject English manifest link when manifest tag is missing
      const heHtml = renderSocialPreviewTemplate(
        compiled,
        parseSocialQuery(new URLSearchParams("room=ABCD")),
      );
      expect(extractHtmlLangDir(heHtml)).toEqual({ lang: "he", dir: "rtl" });
      expect(heHtml).not.toContain("manifest.en.webmanifest");
      expect(extractMetaContent(heHtml, "property", "og:locale")).toBe("he_IL");
    });

    it("resolves canonical origin safely when globalThis.process is undefined (edge runtime)", () => {
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, "process");
      Object.defineProperty(globalThis, "process", {
        value: undefined,
        configurable: true,
        writable: true,
      });

      try {
        expect(resolveCanonicalOrigin(INDEX_HTML)).toBe(DEFAULT_CANONICAL_ORIGIN);
        expect(resolveCanonicalOrigin(undefined, "https://edge.namesis.example")).toBe(
          "https://edge.namesis.example",
        );
      } finally {
        if (descriptor) {
          Object.defineProperty(globalThis, "process", descriptor);
        }
      }
    });
  });
});
