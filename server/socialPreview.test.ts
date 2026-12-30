// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSocialPreviewMetadata,
  DEFAULT_CANONICAL_ORIGIN,
  escapeHtml,
  normalizeCanonicalOrigin,
  parseSocialQuery,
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
        parseSocialQuery(new URLSearchParams("daily=2026-05-01&c=FR&target=420")).daily,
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

    it("validates country and lang strictly", () => {
      expect(parseSocialQuery(new URLSearchParams("country=us&lang=EN"))).toMatchObject({
        country: "US",
        lang: "en",
      });
      expect(parseSocialQuery(new URLSearchParams("country=il&lang=he"))).toMatchObject({
        country: "IL",
        lang: "he",
      });
      expect(parseSocialQuery(new URLSearchParams("country=GB&lang=fr"))).toMatchObject({
        country: null,
        lang: null,
      });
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
    });

    it("rewrites IL Daily Challenge metadata in Hebrew by default and honors ?lang=en override", () => {
      const heOut = rewriteSocialPreviewHtml(
        INDEX_HTML,
        new URLSearchParams("daily=2026-05-01&c=IL&target=350"),
      );
      expect(extractMetaContent(heOut, "property", "og:locale")).toBe("he_IL");
      expect(extractMetaContent(heOut, "property", "og:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg`,
      );
      expect(extractTitle(heOut)).toContain("350");

      const enOut = rewriteSocialPreviewHtml(
        INDEX_HTML,
        new URLSearchParams("daily=2026-05-01&c=IL&target=350&lang=en"),
      );
      expect(extractMetaContent(enOut, "property", "og:locale")).toBe("en_US");
      expect(extractMetaContent(enOut, "property", "og:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
      );
      expect(extractTitle(enOut)).toContain("350");
    });

    it("rewrites room invite metadata with room code while keeping root canonical", () => {
      const output = rewriteSocialPreviewHtml(INDEX_HTML, new URLSearchParams("room=abcde"));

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

      const enRoom = rewriteSocialPreviewHtml(
        INDEX_HTML,
        new URLSearchParams("room=ABCDE&lang=en"),
      );
      expect(extractMetaContent(enRoom, "property", "og:locale")).toBe("en_US");
      expect(extractMetaContent(enRoom, "property", "og:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
      );
      expect(extractCanonicalHref(enRoom)).toBe(`${DEFAULT_CANONICAL_ORIGIN}/`);
    });

    it("sets self-referencing canonical and English tags for ?lang=en and ?country=US", () => {
      const langOut = rewriteSocialPreviewHtml(INDEX_HTML, new URLSearchParams("lang=en"));
      expect(extractCanonicalHref(langOut)).toBe(`${DEFAULT_CANONICAL_ORIGIN}/?lang=en`);
      expect(extractMetaContent(langOut, "property", "og:locale")).toBe("en_US");
      expect(extractMetaContent(langOut, "property", "og:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
      );
      expect(extractMetaContent(langOut, "name", "twitter:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
      );
      expect(extractTitle(langOut)).toContain("Namesis");

      const countryOut = rewriteSocialPreviewHtml(INDEX_HTML, new URLSearchParams("country=US"));
      expect(extractCanonicalHref(countryOut)).toBe(`${DEFAULT_CANONICAL_ORIGIN}/?country=US`);
      expect(extractMetaContent(countryOut, "property", "og:locale")).toBe("en_US");
      expect(extractMetaContent(countryOut, "property", "og:image")).toBe(
        `${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`,
      );
      expect(extractTitle(countryOut)).toContain("U.S.");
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
  });
});
