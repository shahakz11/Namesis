// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAppServer } from "../server/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const INDEX_HTML_PATH = join(REPO_ROOT, "index.html");
const PUBLIC_DIR = join(REPO_ROOT, "public");
const SITEMAP_PATH = join(PUBLIC_DIR, "sitemap.xml");
const ROBOTS_PATH = join(PUBLIC_DIR, "robots.txt");
const SERVER_STATIC_FILES_PATH = join(REPO_ROOT, "server", "staticFiles.ts");
const VERCEL_JSON_PATH = join(REPO_ROOT, "vercel.json");

interface ParsedSitemapAlternate {
  readonly hreflang: string;
  readonly href: string;
}

interface ParsedSitemapUrl {
  readonly loc: string;
  readonly lastmod?: string;
  readonly alternates: readonly ParsedSitemapAlternate[];
}

function extractCanonicalOriginFromIndexHtml(html: string): string {
  const ogImageMatch = html.match(
    /<meta\s+property=["']og:image["']\s+content=["'](https:\/\/[^"']+)["']/i,
  );
  expect(ogImageMatch?.[1]).toBeDefined();
  const ogOrigin = new URL(ogImageMatch![1]!).origin;

  const twitterImageMatch = html.match(
    /<meta\s+name=["']twitter:image["']\s+content=["'](https:\/\/[^"']+)["']/i,
  );
  if (twitterImageMatch?.[1]) {
    expect(new URL(twitterImageMatch[1]).origin).toBe(ogOrigin);
  }

  return ogOrigin;
}

function validateAndParseSitemapXml(xml: string): ParsedSitemapUrl[] {
  expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);

  const withoutDecl = xml.replace(/^<\?xml[^?]*\?>\s*/, "").trim();

  // Verify well-formed balanced tags and no stray angle brackets in text nodes
  const tagStack: string[] = [];
  const tokenRegex = /<(\/?)([A-Za-z_][\w:.-]*)([^<>]*?)(\/?)>|([^<>]+)/g;
  let matchedLength = 0;
  for (const match of withoutDecl.matchAll(tokenRegex)) {
    matchedLength += match[0].length;
    const isClosing = match[1] === "/";
    const tagName = match[2];
    const attrs = match[3] ?? "";
    const isSelfClosing = match[4] === "/";
    const textNode = match[5];

    if (textNode !== undefined) {
      expect(textNode).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/);
      continue;
    }

    expect(tagName).toBeDefined();
    if (isClosing) {
      expect(attrs.trim()).toBe("");
      expect(isSelfClosing).toBe(false);
      expect(tagStack.pop()).toBe(tagName);
    } else if (!isSelfClosing) {
      tagStack.push(tagName!);
    }
  }
  expect(matchedLength).toBe(withoutDecl.length);
  expect(tagStack).toEqual([]);

  const urlsetMatch = withoutDecl.match(
    /^<urlset\s+xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9"\s+xmlns:xhtml="http:\/\/www\.w3\.org\/1999\/xhtml">([\s\S]*)<\/urlset>$/,
  );
  expect(urlsetMatch).not.toBeNull();

  const innerUrlset = urlsetMatch![1]!;
  const urls: ParsedSitemapUrl[] = [];
  for (const urlMatch of innerUrlset.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const body = urlMatch[1]!;
    const locMatch = body.match(/<loc>([^<]+)<\/loc>/);
    expect(locMatch?.[1]).toBeDefined();
    const lastmodMatch = body.match(/<lastmod>([^<]+)<\/lastmod>/);
    const alternates: ParsedSitemapAlternate[] = [];
    for (const altMatch of body.matchAll(
      /<xhtml:link\s+rel="alternate"\s+hreflang="([^"]+)"\s+href="([^"]+)"\s*\/>/g,
    )) {
      alternates.push({
        hreflang: altMatch[1]!,
        href: altMatch[2]!,
      });
    }
    urls.push({
      loc: locMatch![1]!.trim(),
      lastmod: lastmodMatch?.[1]?.trim(),
      alternates,
    });
  }

  return urls;
}

async function startTestServer(distDir: string): Promise<{ server: Server; baseUrl: string }> {
  const server = createAppServer({ distDir });
  await new Promise<void>((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectReady);
      resolveReady();
    });
  });
  const address = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function stopTestServer(server: Server | null): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolveClosed, rejectClosed) => {
    server.close((err) => {
      if (err) {
        rejectClosed(err);
        return;
      }
      resolveClosed();
    });
  });
}

describe("crawl assets: sitemap.xml and robots.txt", () => {
  it("publishes a valid UTF-8 LF Sitemaps 0.9 public/sitemap.xml matching the canonical origin in index.html", () => {
    const rawBytes = readFileSync(SITEMAP_PATH);
    // UTF-8 without BOM
    expect(rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf).toBe(false);

    const xml = rawBytes.toString("utf8");
    expect(xml).not.toContain("\r");
    expect(xml.endsWith("\n")).toBe(true);

    const urls = validateAndParseSitemapXml(xml);
    expect(urls.length).toBeGreaterThanOrEqual(1);

    const indexHtml = readFileSync(INDEX_HTML_PATH, "utf8");
    const canonicalOrigin = extractCanonicalOriginFromIndexHtml(indexHtml);
    const expectedRootUrl = `${canonicalOrigin}/`;
    const expectedEnglishUrl = `${canonicalOrigin}/?lang=en`;
    const expectedPrivacyUrl = `${canonicalOrigin}/privacy`;
    const expectedAlternates = [
      { hreflang: "he-IL", href: expectedRootUrl },
      { hreflang: "en", href: expectedEnglishUrl },
      { hreflang: "x-default", href: expectedRootUrl },
    ];

    for (const entry of urls) {
      const parsed = new URL(entry.loc);
      expect(parsed.protocol).toBe("https:");
      expect(parsed.origin).toBe(canonicalOrigin);
      expect(entry.lastmod).toBeDefined();
      expect(entry.lastmod).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(Date.parse(entry.lastmod!))).toBe(false);
      if (entry.loc !== expectedPrivacyUrl) {
        expect(entry.alternates).toEqual(expectedAlternates);
      }
    }

    expect(urls.map((u) => u.loc)).toEqual([
      expectedRootUrl,
      expectedEnglishUrl,
      expectedPrivacyUrl,
    ]);
  });

  it("configures public/robots.txt with Allow: /, Disallow: /api/, and canonical Sitemap directive", () => {
    const rawBytes = readFileSync(ROBOTS_PATH);
    expect(rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf).toBe(false);

    const robots = rawBytes.toString("utf8");
    expect(robots).not.toContain("\r");
    expect(robots.endsWith("\n")).toBe(true);

    const lines = robots
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);

    expect(lines).toContain("User-agent: *");
    expect(lines).toContain("Allow: /");
    expect(lines).toContain("Disallow: /api/");

    const sitemapLines = lines.filter((line) => line.startsWith("Sitemap:"));
    expect(sitemapLines).toHaveLength(1);

    const sitemapUrl = sitemapLines[0]!.slice("Sitemap:".length).trim();
    const parsedSitemapUrl = new URL(sitemapUrl);
    expect(parsedSitemapUrl.protocol).toBe("https:");
    expect(parsedSitemapUrl.pathname).toBe("/sitemap.xml");

    const indexHtml = readFileSync(INDEX_HTML_PATH, "utf8");
    const canonicalOrigin = extractCanonicalOriginFromIndexHtml(indexHtml);
    expect(parsedSitemapUrl.origin).toBe(canonicalOrigin);

    const sitemapUrls = validateAndParseSitemapXml(readFileSync(SITEMAP_PATH, "utf8"));
    expect(new URL(sitemapUrls[0]!.loc).origin).toBe(parsedSitemapUrl.origin);
  });
});

describe("crawl response headers and routing in server/index.ts and vercel.json", () => {
  let activeServer: Server | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    await stopTestServer(activeServer);
    activeServer = null;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("declares explicit crawl Content-Type headers in server/staticFiles.ts", () => {
    const serverSource = readFileSync(SERVER_STATIC_FILES_PATH, "utf8");
    expect(serverSource).toContain('"/sitemap.xml": "application/xml; charset=utf-8"');
    expect(serverSource).toContain('"/robots.txt": "text/plain; charset=utf-8"');
  });

  it("serves /sitemap.xml and /robots.txt with explicit Content-Type headers and never rewrites them or /api/* to index.html", async () => {
    const started = await startTestServer(PUBLIC_DIR);
    activeServer = started.server;

    const sitemapGet = await fetch(`${started.baseUrl}/sitemap.xml`);
    expect(sitemapGet.status).toBe(200);
    expect(sitemapGet.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    expect(sitemapGet.headers.get("x-content-type-options")).toBe("nosniff");
    const sitemapBody = await sitemapGet.text();
    expect(sitemapBody).toContain("<urlset");
    expect(sitemapBody).not.toContain("<!DOCTYPE");

    const sitemapHead = await fetch(`${started.baseUrl}/sitemap.xml`, { method: "HEAD" });
    expect(sitemapHead.status).toBe(200);
    expect(sitemapHead.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    expect(await sitemapHead.text()).toBe("");

    const robotsGet = await fetch(`${started.baseUrl}/robots.txt`);
    expect(robotsGet.status).toBe(200);
    expect(robotsGet.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(robotsGet.headers.get("x-content-type-options")).toBe("nosniff");
    const robotsBody = await robotsGet.text();
    expect(robotsBody).toContain("Disallow: /api/");
    expect(robotsBody).toContain("Sitemap:");
    expect(robotsBody).not.toContain("<!DOCTYPE");

    const robotsHead = await fetch(`${started.baseUrl}/robots.txt`, { method: "HEAD" });
    expect(robotsHead.status).toBe(200);
    expect(robotsHead.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await robotsHead.text()).toBe("");

    const apiMissing = await fetch(`${started.baseUrl}/api/nonexistent`);
    expect(apiMissing.status).toBe(404);
    expect(apiMissing.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await apiMissing.text()).not.toContain("<!DOCTYPE");
  });

  it("returns 404 instead of SPA index.html when /sitemap.xml or /robots.txt is absent", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "namesis-crawl-test-"));
    tempDirs.push(tempDir);
    writeFileSync(join(tempDir, "index.html"), "<!DOCTYPE html><html><body>SPA</body></html>");

    const started = await startTestServer(tempDir);
    activeServer = started.server;

    for (const crawlPath of ["/sitemap.xml", "/robots.txt"]) {
      const res = await fetch(`${started.baseUrl}${crawlPath}`);
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const text = await res.text();
      expect(text).not.toContain("<!DOCTYPE");
    }
  });

  it("declares explicit crawl headers and excludes /sitemap.xml, /robots.txt, and /api/ from SPA rewrites in vercel.json", () => {
    const vercelConfig = JSON.parse(readFileSync(VERCEL_JSON_PATH, "utf8")) as {
      headers?: Array<{
        source: string;
        headers: Array<{ key: string; value: string }>;
      }>;
      rewrites?: Array<{ source: string; destination: string }>;
    };

    const findHeader = (source: string, key: string): string | undefined => {
      const rule = vercelConfig.headers?.find((entry) => entry.source === source);
      return rule?.headers.find((header) => header.key.toLowerCase() === key.toLowerCase())?.value;
    };

    expect(findHeader("/sitemap.xml", "Content-Type")).toBe("application/xml; charset=utf-8");
    expect(findHeader("/robots.txt", "Content-Type")).toBe("text/plain; charset=utf-8");

    const spaRewrite = vercelConfig.rewrites?.find((rule) => rule.destination === "/index.html");
    expect(spaRewrite).toBeDefined();
    const rewriteRegex = new RegExp(`^${spaRewrite!.source}$`);

    expect(rewriteRegex.test("/sitemap.xml")).toBe(false);
    expect(rewriteRegex.test("/robots.txt")).toBe(false);
    expect(rewriteRegex.test("/api/room")).toBe(false);
    expect(rewriteRegex.test("/api/health")).toBe(false);
    expect(rewriteRegex.test("/api")).toBe(false);
    expect(rewriteRegex.test("/assets/index.js")).toBe(false);
    expect(rewriteRegex.test("/")).toBe(true);
    expect(rewriteRegex.test("/room/ABCD")).toBe(true);
  });

  it("strips hidden sourcemaps from dist after npm run build:deploy in vercel.json", () => {
    const vercelConfig = JSON.parse(readFileSync(VERCEL_JSON_PATH, "utf8")) as {
      buildCommand?: string;
      outputDirectory?: string;
    };

    expect(vercelConfig.outputDirectory).toBe("dist");
    expect(vercelConfig.buildCommand).toContain("npm run build:deploy");
    expect(vercelConfig.buildCommand).toMatch(
      /&&\s*find\s+dist\b.*-name\s+['"]?\*\.map['"]?\s+-delete\b/,
    );
  });
});
