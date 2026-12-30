// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build, createServer, type ViteDevServer } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CANONICAL_ORIGIN } from "../src/config/site.ts";
import {
  transformCanonicalOriginHtml,
  transformCanonicalOriginRobotsTxt,
  transformCanonicalOriginSitemapXml,
} from "../vite.config.ts";

const INDEX_HTML_PATH = resolve(import.meta.dirname, "..", "index.html");
const ROBOTS_TXT_PATH = resolve(import.meta.dirname, "..", "public", "robots.txt");
const SITEMAP_XML_PATH = resolve(import.meta.dirname, "..", "public", "sitemap.xml");

function extractJsonLd(html: string): Record<string, unknown> {
  const match = html.match(
    /<script\s+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i,
  );
  expect(match?.[1]).toBeDefined();
  return JSON.parse(match?.[1] ?? "{}") as Record<string, unknown>;
}

describe("canonical origin HTML and crawl asset transforms", () => {
  const originalEnv = process.env["VITE_CANONICAL_ORIGIN"];
  const tempDirs: string[] = [];
  let activeDevServer: ViteDevServer | null = null;

  afterEach(async () => {
    if (activeDevServer) {
      await activeDevServer.close();
      activeDevServer = null;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    if (originalEnv === undefined) {
      delete process.env["VITE_CANONICAL_ORIGIN"];
    } else {
      process.env["VITE_CANONICAL_ORIGIN"] = originalEnv;
    }
  });

  it("rewrites canonical, hreflang, OpenGraph, Twitter, and JSON-LD URLs to a custom origin while preserving /og-image.jpg", () => {
    const sourceHtml = readFileSync(INDEX_HTML_PATH, "utf8");
    const transformed = transformCanonicalOriginHtml(sourceHtml, "https://namesis.app");

    expect(transformed).toContain('<link rel="canonical" href="https://namesis.app/" />');
    expect(transformed).toContain(
      '<link rel="alternate" hreflang="he-IL" href="https://namesis.app/" />',
    );
    expect(transformed).toContain(
      '<link rel="alternate" hreflang="en" href="https://namesis.app/?lang=en" />',
    );
    expect(transformed).toContain(
      '<link rel="alternate" hreflang="x-default" href="https://namesis.app/" />',
    );
    expect(transformed).toContain('<meta property="og:url" content="https://namesis.app/" />');
    expect(transformed).toContain(
      '<meta property="og:image" content="https://namesis.app/og-image.jpg" />',
    );
    expect(transformed).toContain(
      '<meta property="og:image:secure_url" content="https://namesis.app/og-image.jpg" />',
    );
    expect(transformed).toContain('<meta property="og:image:type" content="image/jpeg" />');
    expect(transformed).toContain(
      '<meta name="twitter:image" content="https://namesis.app/og-image.jpg" />',
    );
    expect(transformed).toContain('name="twitter:image:alt"');
    expect(transformed).not.toContain("namesis.netlify.app");
    expect(transformed).not.toContain("og-image.png");

    const jsonLd = extractJsonLd(transformed);
    expect(jsonLd["url"]).toBe("https://namesis.app/");
    expect(jsonLd["image"]).toBe("https://namesis.app/og-image.jpg");
    expect(jsonLd["name"]).toBe("Namesis");
    expect(jsonLd["applicationCategory"]).toBe("Game");
  });

  it("falls back to DEFAULT_CANONICAL_ORIGIN on invalid origin and injects missing canonical/og:url tags", () => {
    const minimalHtml = "<!DOCTYPE html><html><head><title>Test</title></head><body></body></html>";
    const transformed = transformCanonicalOriginHtml(minimalHtml, "javascript:alert(1)");

    expect(transformed).toContain(`<link rel="canonical" href="${DEFAULT_CANONICAL_ORIGIN}/" />`);
    expect(transformed).toContain(
      `<meta property="og:url" content="${DEFAULT_CANONICAL_ORIGIN}/" />`,
    );
    expect(transformed).toContain(
      `<meta property="og:image" content="${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg" />`,
    );
    expect(transformed).toContain(
      `<meta property="og:image:secure_url" content="${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg" />`,
    );
    expect(transformed).toContain(
      `<meta name="twitter:image" content="${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg" />`,
    );
  });

  it("rewrites Sitemap URLs in robots.txt for custom origins, falls back on invalid origins, and preserves query strings and LF endings", () => {
    const sourceRobots = readFileSync(ROBOTS_TXT_PATH, "utf8");
    const customRobots = transformCanonicalOriginRobotsTxt(sourceRobots, "https://namesis.app");

    expect(customRobots).toContain("User-agent: *");
    expect(customRobots).toContain("Allow: /");
    expect(customRobots).toContain("Disallow: /api/");
    expect(customRobots).toContain("Sitemap: https://namesis.app/sitemap.xml");
    expect(customRobots).not.toContain("namesis.netlify.app");
    expect(customRobots).not.toContain("\r");
    expect(customRobots.endsWith("\n")).toBe(true);

    const fallbackRobots = transformCanonicalOriginRobotsTxt(
      "User-agent: *\nSitemap: https://custom.example.com/sitemap.xml\n",
      "javascript:alert(1)",
    );
    expect(fallbackRobots).toBe(
      `User-agent: *\nSitemap: ${DEFAULT_CANONICAL_ORIGIN}/sitemap.xml\n`,
    );

    const queryRobots = transformCanonicalOriginRobotsTxt(
      "User-agent: *\nSitemap: http://old.example:8080/sitemap.xml?lang=en&v=2\n",
      "https://namesis.app/",
    );
    expect(queryRobots).toBe(
      "User-agent: *\nSitemap: https://namesis.app/sitemap.xml?lang=en&v=2\n",
    );
    expect(queryRobots).not.toContain("\r");
  });

  it("rewrites <loc> and xhtml:link href URLs in sitemap.xml for custom origins, falls back on invalid origins, and preserves query strings, XML entities, <lastmod>, and LF endings", () => {
    const sourceSitemap = readFileSync(SITEMAP_XML_PATH, "utf8");
    const customSitemap = transformCanonicalOriginSitemapXml(sourceSitemap, "https://namesis.app");

    expect(customSitemap).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(customSitemap).toContain(
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
    );
    expect(customSitemap).toContain("<loc>https://namesis.app/</loc>");
    expect(customSitemap).toContain("<loc>https://namesis.app/?lang=en</loc>");
    expect(customSitemap).toContain(
      '<xhtml:link rel="alternate" hreflang="he-IL" href="https://namesis.app/" />',
    );
    expect(customSitemap).toContain(
      '<xhtml:link rel="alternate" hreflang="en" href="https://namesis.app/?lang=en" />',
    );
    expect(customSitemap).toContain(
      '<xhtml:link rel="alternate" hreflang="x-default" href="https://namesis.app/" />',
    );
    expect(customSitemap).toContain("<lastmod>");
    expect(customSitemap).not.toContain("namesis.netlify.app");
    expect(customSitemap).not.toContain("\r");
    expect(customSitemap.endsWith("\n")).toBe(true);

    const multiSitemap = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
      "  <url>",
      "    <loc>https://old.example.com/</loc>",
      "    <lastmod>2026-12-28</lastmod>",
      '    <xhtml:link rel="alternate" hreflang="he-IL" href="https://old.example.com/" />',
      '    <xhtml:link rel="alternate" hreflang="en" href="https://old.example.com/?lang=en&amp;mode=daily" />',
      "  </url>",
      "  <url>",
      "    <loc>https://old.example.com/?lang=en&amp;mode=daily</loc>",
      "    <lastmod>2026-12-29</lastmod>",
      '    <xhtml:link rel="alternate" hreflang="he-IL" href="https://old.example.com/" />',
      '    <xhtml:link rel="alternate" hreflang="en" href="https://old.example.com/?lang=en&amp;mode=daily" />',
      "  </url>",
      "</urlset>",
      "",
    ].join("\n");

    const customMulti = transformCanonicalOriginSitemapXml(multiSitemap, "https://namesis.app");
    expect(customMulti).toContain("<loc>https://namesis.app/</loc>");
    expect(customMulti).toContain("<loc>https://namesis.app/?lang=en&amp;mode=daily</loc>");
    expect(customMulti).toContain(
      '<xhtml:link rel="alternate" hreflang="he-IL" href="https://namesis.app/" />',
    );
    expect(customMulti).toContain(
      '<xhtml:link rel="alternate" hreflang="en" href="https://namesis.app/?lang=en&amp;mode=daily" />',
    );
    expect(customMulti).toContain("<lastmod>2026-12-28</lastmod>");
    expect(customMulti).toContain("<lastmod>2026-12-29</lastmod>");
    expect(customMulti).toContain('xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"');
    expect(customMulti).toContain('xmlns:xhtml="http://www.w3.org/1999/xhtml"');
    expect(customMulti).not.toContain("old.example.com");
    expect(customMulti).not.toContain("\r");
    expect(customMulti.endsWith("\n")).toBe(true);

    const fallbackMulti = transformCanonicalOriginSitemapXml(multiSitemap, "not-a-valid-origin");
    expect(fallbackMulti).toContain(`<loc>${DEFAULT_CANONICAL_ORIGIN}/</loc>`);
    expect(fallbackMulti).toContain(
      `<loc>${DEFAULT_CANONICAL_ORIGIN}/?lang=en&amp;mode=daily</loc>`,
    );
    expect(fallbackMulti).toContain(
      `<xhtml:link rel="alternate" hreflang="en" href="${DEFAULT_CANONICAL_ORIGIN}/?lang=en&amp;mode=daily" />`,
    );
  });

  it("emits consistent canonical metadata and crawl assets in Vite production builds for default and custom VITE_CANONICAL_ORIGIN", async () => {
    const runBuild = async (origin?: string) => {
      if (origin === undefined) {
        delete process.env["VITE_CANONICAL_ORIGIN"];
      } else {
        process.env["VITE_CANONICAL_ORIGIN"] = origin;
      }

      const result = await build({
        logLevel: "silent",
        build: { write: false },
      });

      const outputs = Array.isArray(result)
        ? result.flatMap((item) => ("output" in item ? item.output : []))
        : "output" in result
          ? result.output
          : [];

      const getAssetText = (fileName: string): string => {
        const asset = outputs.find((item) => item.type === "asset" && item.fileName === fileName);
        expect(asset).toBeDefined();
        return asset && asset.type === "asset" ? String(asset.source) : "";
      };

      const html = getAssetText("index.html");
      const robotsTxt = getAssetText("robots.txt");
      const sitemapXml = getAssetText("sitemap.xml");
      const jsCode = outputs
        .filter((item) => item.type === "chunk")
        .map((chunk) => chunk.code)
        .join("\n");

      return { html, robotsTxt, sitemapXml, jsCode };
    };

    const defaultBuild = await runBuild(undefined);
    expect(defaultBuild.html).toContain(
      `<link rel="canonical" href="${DEFAULT_CANONICAL_ORIGIN}/" />`,
    );
    expect(defaultBuild.html).toContain(
      `<meta property="og:url" content="${DEFAULT_CANONICAL_ORIGIN}/" />`,
    );
    expect(defaultBuild.html).toContain(
      `<meta property="og:image" content="${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg" />`,
    );
    expect(defaultBuild.html).toContain(
      `<meta property="og:image:secure_url" content="${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg" />`,
    );
    expect(defaultBuild.html).toContain(
      `<meta name="twitter:image" content="${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg" />`,
    );
    expect(extractJsonLd(defaultBuild.html)["url"]).toBe(`${DEFAULT_CANONICAL_ORIGIN}/`);
    expect(extractJsonLd(defaultBuild.html)["image"]).toBe(
      `${DEFAULT_CANONICAL_ORIGIN}/og-image.jpg`,
    );
    expect(defaultBuild.jsCode).toContain(DEFAULT_CANONICAL_ORIGIN);
    expect(defaultBuild.robotsTxt).toContain(`Sitemap: ${DEFAULT_CANONICAL_ORIGIN}/sitemap.xml`);
    expect(defaultBuild.robotsTxt).not.toContain("\r");
    expect(defaultBuild.sitemapXml).toContain(`<loc>${DEFAULT_CANONICAL_ORIGIN}/</loc>`);
    expect(defaultBuild.sitemapXml).not.toContain("\r");

    const customBuild = await runBuild("https://namesis.app");
    expect(customBuild.html).toContain('<link rel="canonical" href="https://namesis.app/" />');
    expect(customBuild.html).toContain('<meta property="og:url" content="https://namesis.app/" />');
    expect(customBuild.html).toContain(
      '<meta property="og:image" content="https://namesis.app/og-image.jpg" />',
    );
    expect(customBuild.html).toContain(
      '<meta property="og:image:secure_url" content="https://namesis.app/og-image.jpg" />',
    );
    expect(customBuild.html).toContain(
      '<meta name="twitter:image" content="https://namesis.app/og-image.jpg" />',
    );
    expect(customBuild.html).not.toContain("namesis.netlify.app");
    expect(extractJsonLd(customBuild.html)["url"]).toBe("https://namesis.app/");
    expect(extractJsonLd(customBuild.html)["image"]).toBe("https://namesis.app/og-image.jpg");
    expect(customBuild.jsCode).toContain("https://namesis.app");
    expect(customBuild.robotsTxt).toContain("Sitemap: https://namesis.app/sitemap.xml");
    expect(customBuild.robotsTxt).not.toContain("namesis.netlify.app");
    expect(customBuild.robotsTxt).not.toContain("\r");
    expect(customBuild.sitemapXml).toContain("<loc>https://namesis.app/</loc>");
    expect(customBuild.sitemapXml).not.toContain("namesis.netlify.app");
    expect(customBuild.sitemapXml).not.toContain("\r");
  }, 60_000);

  it("overwrites copied public/ crawl assets on disk builds with custom VITE_CANONICAL_ORIGIN", async () => {
    const tempOutDir = mkdtempSync(join(tmpdir(), "namesis-canonical-dist-"));
    tempDirs.push(tempOutDir);
    process.env["VITE_CANONICAL_ORIGIN"] = "https://namesis.app";

    await build({
      logLevel: "silent",
      build: { outDir: tempOutDir, emptyOutDir: true },
    });

    const robotsBytes = readFileSync(join(tempOutDir, "robots.txt"));
    expect(robotsBytes[0] === 0xef && robotsBytes[1] === 0xbb && robotsBytes[2] === 0xbf).toBe(
      false,
    );
    const robotsText = robotsBytes.toString("utf8");
    expect(robotsText).toContain("Sitemap: https://namesis.app/sitemap.xml");
    expect(robotsText).not.toContain("namesis.netlify.app");
    expect(robotsText).not.toContain("\r");
    expect(robotsText.endsWith("\n")).toBe(true);

    const sitemapBytes = readFileSync(join(tempOutDir, "sitemap.xml"));
    expect(sitemapBytes[0] === 0xef && sitemapBytes[1] === 0xbb && sitemapBytes[2] === 0xbf).toBe(
      false,
    );
    const sitemapText = sitemapBytes.toString("utf8");
    expect(sitemapText).toContain("<loc>https://namesis.app/</loc>");
    expect(sitemapText).toContain("<lastmod>");
    expect(sitemapText).not.toContain("namesis.netlify.app");
    expect(sitemapText).not.toContain("\r");
    expect(sitemapText.endsWith("\n")).toBe(true);
  }, 60_000);

  it("skips crawl asset emission gracefully when publicDir is disabled", async () => {
    process.env["VITE_CANONICAL_ORIGIN"] = "https://namesis.app";

    const result = await build({
      logLevel: "silent",
      publicDir: false,
      build: { write: false },
    });

    const outputs = Array.isArray(result)
      ? result.flatMap((item) => ("output" in item ? item.output : []))
      : "output" in result
        ? result.output
        : [];

    expect(outputs.find((item) => item.fileName === "robots.txt")).toBeUndefined();
    expect(outputs.find((item) => item.fileName === "sitemap.xml")).toBeUndefined();

    const partialPublicDir = mkdtempSync(join(tmpdir(), "namesis-partial-public-"));
    tempDirs.push(partialPublicDir);
    writeFileSync(
      join(partialPublicDir, "robots.txt"),
      "User-agent: *\nSitemap: https://namesis.netlify.app/sitemap.xml\n",
      "utf8",
    );

    const partialResult = await build({
      logLevel: "silent",
      publicDir: partialPublicDir,
      build: { write: false },
    });
    const partialOutputs = Array.isArray(partialResult)
      ? partialResult.flatMap((item) => ("output" in item ? item.output : []))
      : "output" in partialResult
        ? partialResult.output
        : [];

    const emittedRobots = partialOutputs.find(
      (item) => item.type === "asset" && item.fileName === "robots.txt",
    );
    expect(emittedRobots).toBeDefined();
    expect(
      emittedRobots && emittedRobots.type === "asset" ? String(emittedRobots.source) : "",
    ).toBe("User-agent: *\nSitemap: https://namesis.app/sitemap.xml\n");
    expect(partialOutputs.find((item) => item.fileName === "sitemap.xml")).toBeUndefined();
  }, 60_000);

  it("serves rewritten /robots.txt and /sitemap.xml with explicit Content-Type headers in Vite dev server", async () => {
    process.env["VITE_CANONICAL_ORIGIN"] = "https://namesis.app";

    const server = await createServer({
      logLevel: "silent",
      server: { port: 0, host: "127.0.0.1" },
    });
    activeDevServer = server;
    await server.listen();

    const address = server.httpServer?.address() as AddressInfo | null;
    expect(address).not.toBeNull();
    const baseUrl = `http://127.0.0.1:${address!.port}`;

    const robotsRes = await fetch(`${baseUrl}/robots.txt`);
    expect(robotsRes.status).toBe(200);
    expect(robotsRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const robotsBody = await robotsRes.text();
    expect(robotsBody).toContain("Sitemap: https://namesis.app/sitemap.xml");
    expect(robotsBody).not.toContain("namesis.netlify.app");

    const robotsHead = await fetch(`${baseUrl}/robots.txt`, { method: "HEAD" });
    expect(robotsHead.status).toBe(200);
    expect(robotsHead.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await robotsHead.text()).toBe("");

    const sitemapRes = await fetch(`${baseUrl}/sitemap.xml`);
    expect(sitemapRes.status).toBe(200);
    expect(sitemapRes.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    const sitemapBody = await sitemapRes.text();
    expect(sitemapBody).toContain("<loc>https://namesis.app/</loc>");
    expect(sitemapBody).not.toContain("namesis.netlify.app");

    const sitemapHead = await fetch(`${baseUrl}/sitemap.xml`, { method: "HEAD" });
    expect(sitemapHead.status).toBe(200);
    expect(sitemapHead.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    expect(await sitemapHead.text()).toBe("");
  }, 60_000);
});
