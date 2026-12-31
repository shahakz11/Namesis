// @vitest-environment node
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "vite";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createAppServer } from "../server/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const VERCEL_JSON_PATH = join(REPO_ROOT, "vercel.json");
const MAIN_TS_PATH = join(REPO_ROOT, "src", "main.ts");
const VITE_CONFIG_PATH = join(REPO_ROOT, "vite.config.ts");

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

function extractPrecacheUrls(swSource: string): string[] {
  const match = swSource.match(/precacheAndRoute\(\s*(\[[\s\S]*?\])\s*,/);
  expect(match?.[1], "Expected workbox precacheAndRoute manifest array in sw.js").toBeDefined();
  const entries = JSON.parse(match![1]!) as Array<{ url: string; revision: string | null }>;
  return entries.map((entry) => entry.url);
}

describe("PWA service worker build output and precache manifest", () => {
  const buildDir = mkdtempSync(join(tmpdir(), "namesis-pwa-build-"));
  let swSource = "";
  let precacheUrls: string[] = [];

  afterAll(() => {
    rmSync(buildDir, { recursive: true, force: true });
  });

  it("emits sw.js with selective precaching, navigation fallback denylist, and bounded runtime shard cache", async () => {
    await build({
      mode: "production",
      logLevel: "silent",
      build: {
        outDir: buildDir,
        emptyOutDir: true,
        write: true,
      },
    });

    const swPath = join(buildDir, "sw.js");
    expect(existsSync(swPath), "Expected production build to emit sw.js").toBe(true);
    swSource = readFileSync(swPath, "utf8");

    const workboxFiles = readdirSync(buildDir).filter((file) => /^workbox-[^/]+\.js$/.test(file));
    expect(workboxFiles.length).toBeGreaterThanOrEqual(1);

    // Ensure both manifest.webmanifest and manifest.en.webmanifest from public/ are preserved untouched
    expect(existsSync(join(buildDir, "manifest.webmanifest"))).toBe(true);
    expect(existsSync(join(buildDir, "manifest.en.webmanifest"))).toBe(true);
    const indexHtml = readFileSync(join(buildDir, "index.html"), "utf8");
    expect(indexHtml).not.toContain("vite-plugin-pwa:register-sw");

    precacheUrls = extractPrecacheUrls(swSource);
    expect(precacheUrls).toContain("index.html");
    expect(precacheUrls).toContain("manifest.webmanifest");
    expect(precacheUrls).toContain("manifest.en.webmanifest");
    expect(precacheUrls).toContain("favicon.svg");

    // Critical app shell bundles plus hostStatusBanner (for offline host disconnect recovery)
    const requiredPatterns: ReadonlyArray<{ label: string; pattern: RegExp }> = [
      { label: "assets/index-*.js", pattern: /^assets\/index-[^/]+\.js$/ },
      { label: "assets/index-*.css", pattern: /^assets\/index-[^/]+\.css$/ },
      { label: "assets/types-*.js", pattern: /^assets\/types-[^/]+\.js$/ },
      { label: "assets/bootBridge-*.js", pattern: /^assets\/bootBridge-[^/]+\.js$/ },
      { label: "assets/storageKeys-*.js", pattern: /^assets\/storageKeys-[^/]+\.js$/ },
      { label: "assets/storage-*.js", pattern: /^assets\/storage-[^/]+\.js$/ },
      { label: "assets/i18n-*.js", pattern: /^assets\/i18n-[^/]+\.js$/ },
      { label: "assets/dom-*.js", pattern: /^assets\/dom-[^/]+\.js$/ },
      { label: "assets/announcer-*.js", pattern: /^assets\/announcer-[^/]+\.js$/ },
      { label: "assets/hostStatusBanner-*.js", pattern: /^assets\/hostStatusBanner-[^/]+\.js$/ },
    ];
    for (const { label, pattern } of requiredPatterns) {
      expect(
        precacheUrls.some((url) => pattern.test(url)),
        `Expected precache manifest to include an entry matching "${label}"`,
      ).toBe(true);
    }

    // Every critical-path JS/CSS bundle referenced by built index.html must be precached
    const htmlAssetRefs = [
      ...new Set(
        [...indexHtml.matchAll(/(?:src|href)="\/(assets\/[^"]+\.(?:js|css))"/g)].map(
          (match) => match[1]!,
        ),
      ),
    ];
    expect(htmlAssetRefs.length).toBeGreaterThanOrEqual(8);
    for (const assetRef of htmlAssetRefs) {
      expect(
        precacheUrls,
        `Expected critical-path asset "${assetRef}" from index.html to be precached`,
      ).toContain(assetRef);
    }

    // Regression ceiling: prevent reintroducing broad assets/*.{js,css} precaching
    const viteConfigSource = readFileSync(VITE_CONFIG_PATH, "utf8");
    expect(viteConfigSource).not.toContain('"assets/*.{js,css}"');
    expect(
      precacheUrls.length,
      `Expected scoped precache manifest to stay <= 15 entries, got ${precacheUrls.length}`,
    ).toBeLessThanOrEqual(15);

    const totalPrecacheGzipBytes = precacheUrls.reduce((sum, url) => {
      const content = readFileSync(join(buildDir, url));
      return sum + gzipSync(content).byteLength;
    }, 0);
    expect(
      totalPrecacheGzipBytes,
      `Expected total gzipped precache size to stay under 110 KiB, got ${(totalPrecacheGzipBytes / 1024).toFixed(2)} KiB`,
    ).toBeLessThan(110 * 1024);

    // Strictly exclude PNG icons, Israeli & US name datasets, locale catalogs, and lazy feature chunks
    for (const excludedIcon of ["icon-192.png", "icon-512.png", "apple-touch-icon.png"]) {
      expect(precacheUrls).not.toContain(excludedIcon);
    }
    expect(
      precacheUrls.some((url) => /^assets\/names-db-/i.test(url)),
      "Expected precache manifest to exclude all names-db-* datasets",
    ).toBe(false);

    const excludedLazySubstrings = [
      "assets/names-db-us-",
      "assets/deferredHe-",
      "assets/deferredEn-",
      "assets/en-",
      "assets/lobby-",
      "assets/countdown-",
      "assets/input-",
      "assets/results-",
      "assets/podium-",
      "assets/modals-",
      "assets/avatarPicker-",
      "assets/nameInsightsCard-",
      "assets/nameInsights-",
      "assets/invitePanel-",
      "assets/reactions-",
      "assets/kickPlayerButton-",
      "assets/peerjs-",
      "assets/hostTransport-",
      "assets/qrcode-",
      "assets/clientTransport-",
      "assets/transportHelpers-",
      "assets/web-vitals-",
    ];
    for (const substring of excludedLazySubstrings) {
      expect(
        precacheUrls.some((url) => url.includes(substring)),
        `Expected precache manifest to exclude non-critical chunk matching "${substring}"`,
      ).toBe(false);
    }

    // Strictly exclude all demographic insight shards, US binary dataset, social share OG images, and font binaries
    const builtAssetFiles = readdirSync(join(buildDir, "assets"));
    const usBinFiles = builtAssetFiles.filter((file) => /^names-db-us-[^/]+\.bin$/i.test(file));
    expect(usBinFiles).toHaveLength(1);
    expect(precacheUrls.some((url) => /\.bin$/i.test(url))).toBe(false);

    const shardEntries = precacheUrls.filter((url) => /name-insights-[a-z]+-shard-\d+/i.test(url));
    expect(shardEntries).toHaveLength(0);
    expect(precacheUrls.some((url) => /og-image\./i.test(url))).toBe(false);
    expect(precacheUrls.some((url) => /\.(?:woff2?|ttf|otf)$/i.test(url))).toBe(false);

    // Navigation fallback to /index.html with denylist excluding /api/, /sitemap.xml, /robots.txt
    expect(swSource).toContain('createHandlerBoundToURL("/index.html")');
    expect(swSource).toContain("denylist:");
    expect(swSource).toMatch(/\/api/);
    expect(swSource).toMatch(/sitemap\\\.xml/);
    expect(swSource).toMatch(/robots\\\.txt/);

    const routeSegments = swSource.split("registerRoute(").slice(1);
    const findRouteSegment = (cacheName: string): string => {
      const segment = routeSegments.find((entry) => entry.includes(`"${cacheName}"`));
      expect(
        segment,
        `Expected registerRoute call for cache "${cacheName}" in sw.js`,
      ).toBeDefined();
      return segment!;
    };
    const extractRouteRegex = (segment: string): RegExp => {
      const match = segment.match(/^\s*(\/[^,\n]+\/[a-z]*)/);
      expect(match?.[1]).toBeDefined();
      const lastSlash = match![1]!.lastIndexOf("/");
      return new RegExp(match![1]!.slice(1, lastSlash), match![1]!.slice(lastSlash + 1));
    };

    // Bounded runtime caching rule for demographic shards
    const shardRoute = findRouteSegment("namesis-name-insights-shards-v1");
    expect(shardRoute).toMatch(/CacheFirst/);
    expect(shardRoute).toMatch(/maxEntries:\s*64\b/);
    expect(shardRoute).toMatch(/maxAgeSeconds:\s*2592e3|maxAgeSeconds:\s*2592000\b/);
    expect(shardRoute).toMatch(/statuses:\s*\[0,\s*200\]/);

    // Bounded runtime caching rule for optional US dataset (.js loader + .bin data asset)
    const usDatasetRoute = findRouteSegment("namesis-names-db-us-v1");
    expect(usDatasetRoute).toMatch(/names-db-us-/);
    expect(usDatasetRoute).toMatch(/bin/);
    const usRouteRegex = extractRouteRegex(usDatasetRoute);
    expect(usRouteRegex.test(`/assets/${usBinFiles[0]}`)).toBe(true);
    expect(usRouteRegex.test("/assets/names-db-us-abc123.js")).toBe(true);
    expect(usDatasetRoute).toMatch(/CacheFirst/);
    expect(usDatasetRoute).toMatch(/maxEntries:\s*2\b/);
    expect(usDatasetRoute).toMatch(/maxAgeSeconds:\s*2592e3|maxAgeSeconds:\s*2592000\b/);
    expect(usDatasetRoute).toMatch(/statuses:\s*\[0,\s*200\]/);

    // Bounded runtime caching rule for Israeli CBS dataset
    const ilDatasetRoute = findRouteSegment("namesis-names-db-il-v1");
    const ilRouteRegex = extractRouteRegex(ilDatasetRoute);
    expect(ilRouteRegex.test("/assets/names-db-abc123.js")).toBe(true);
    expect(ilRouteRegex.test("/assets/names-db-us-abc123.js")).toBe(false);
    expect(ilDatasetRoute).toMatch(/CacheFirst/);
    expect(ilDatasetRoute).toMatch(/maxEntries:\s*2\b/);
    expect(ilDatasetRoute).toMatch(/maxAgeSeconds:\s*2592e3|maxAgeSeconds:\s*2592000\b/);
    expect(ilDatasetRoute).toMatch(/statuses:\s*\[0,\s*200\]/);

    // Bounded runtime caching rule for hashed lazy scripts and stylesheets
    const lazyAssetsRoute = findRouteSegment("namesis-lazy-assets-v1");
    const lazyAssetsRegex = extractRouteRegex(lazyAssetsRoute);
    expect(lazyAssetsRegex.test("/assets/lobby-abc123.js")).toBe(true);
    expect(lazyAssetsRegex.test("/assets/theme-abc123.css")).toBe(true);
    expect(lazyAssetsRegex.test("/assets/name-insights-il-shard-0-abc.json")).toBe(false);
    expect(lazyAssetsRoute).toMatch(/CacheFirst/);
    expect(lazyAssetsRoute).toMatch(/maxEntries:\s*80\b/);
    expect(lazyAssetsRoute).toMatch(/maxAgeSeconds:\s*2592e3|maxAgeSeconds:\s*2592000\b/);
    expect(lazyAssetsRoute).toMatch(/statuses:\s*\[0,\s*200\]/);

    // Dedicated dataset caches must precede the generic lazy assets route
    const usRouteIdx = routeSegments.indexOf(usDatasetRoute);
    const ilRouteIdx = routeSegments.indexOf(ilDatasetRoute);
    const lazyRouteIdx = routeSegments.indexOf(lazyAssetsRoute);
    expect(usRouteIdx).toBeLessThan(lazyRouteIdx);
    expect(ilRouteIdx).toBeLessThan(lazyRouteIdx);

    // Bounded runtime caching rule for PWA icons
    const pwaIconsRoute = findRouteSegment("namesis-pwa-icons-v1");
    const pwaIconsRegex = extractRouteRegex(pwaIconsRoute);
    expect(pwaIconsRegex.test("/icon-192.png")).toBe(true);
    expect(pwaIconsRegex.test("/icon-512.png")).toBe(true);
    expect(pwaIconsRegex.test("/apple-touch-icon.png")).toBe(true);
    expect(pwaIconsRegex.test("/og-image.png")).toBe(false);
    expect(pwaIconsRoute).toMatch(/StaleWhileRevalidate/);
    expect(pwaIconsRoute).toMatch(/maxEntries:\s*8\b/);
    expect(pwaIconsRoute).toMatch(/maxAgeSeconds:\s*2592e3|maxAgeSeconds:\s*2592000\b/);
    expect(pwaIconsRoute).toMatch(/statuses:\s*\[0,\s*200\]/);

    // Bounded runtime caching rule for Google Fonts stylesheets
    const googleFontsStylesheetsRoute = findRouteSegment("namesis-google-fonts-stylesheets-v1");
    expect(googleFontsStylesheetsRoute).toMatch(/fonts\\\.googleapis\\\.com/);
    expect(googleFontsStylesheetsRoute).toMatch(/StaleWhileRevalidate/);
    expect(googleFontsStylesheetsRoute).toMatch(/maxEntries:\s*8\b/);
    expect(googleFontsStylesheetsRoute).toMatch(
      /maxAgeSeconds:\s*2592e3|maxAgeSeconds:\s*2592000\b/,
    );
    expect(googleFontsStylesheetsRoute).toMatch(/statuses:\s*\[0,\s*200\]/);

    // Bounded runtime caching rule for Google Fonts webfont binaries
    const googleFontsWebfontsRoute = findRouteSegment("namesis-google-fonts-webfonts-v1");
    expect(googleFontsWebfontsRoute).toMatch(/fonts\\\.gstatic\\\.com/);
    expect(googleFontsWebfontsRoute).toMatch(/CacheFirst/);
    expect(googleFontsWebfontsRoute).toMatch(/maxEntries:\s*16\b/);
    expect(googleFontsWebfontsRoute).toMatch(
      /maxAgeSeconds:\s*31536e3|maxAgeSeconds:\s*31536000\b/,
    );
    expect(googleFontsWebfontsRoute).toMatch(/statuses:\s*\[0,\s*200\]/);

    // Prompt update mode: supports SKIP_WAITING message without forced auto-skipWaiting
    expect(swSource).toContain("SKIP_WAITING");
    expect(swSource).toContain("cleanupOutdatedCaches");
  }, 30000);
});

describe("service worker response headers and routing in server/index.ts and vercel.json", () => {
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

  it("serves /sw.js and /workbox-*.js with Cache-Control: no-cache and JS MIME type, and keeps /api/* on no-store", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "namesis-sw-server-"));
    tempDirs.push(tempDir);
    writeFileSync(join(tempDir, "index.html"), "<!DOCTYPE html><html><body>SPA</body></html>");
    writeFileSync(join(tempDir, "sw.js"), "self.addEventListener('fetch', () => {});");
    writeFileSync(join(tempDir, "workbox-abc12345.js"), "/* workbox runtime */");

    const started = await startTestServer(tempDir);
    activeServer = started.server;

    for (const swPath of ["/sw.js", "/workbox-abc12345.js"]) {
      const res = await fetch(`${started.baseUrl}${swPath}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-cache");
      expect(res.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await res.text()).not.toContain("<!DOCTYPE");
    }

    const apiHealth = await fetch(`${started.baseUrl}/api/health`);
    expect(apiHealth.status).toBe(200);
    expect(apiHealth.headers.get("cache-control")).toBe("no-store");

    const apiMissing = await fetch(`${started.baseUrl}/api/unknown`);
    expect(apiMissing.status).toBe(404);
    expect(apiMissing.headers.get("cache-control")).toBe("no-store");

    mkdirSync(join(tempDir, "screenshots"), { recursive: true });
    writeFileSync(join(tempDir, "screenshots", "mobile-home.png"), Buffer.from([137, 80, 78, 71]));
    const screenshotRes = await fetch(`${started.baseUrl}/screenshots/mobile-home.png`);
    expect(screenshotRes.status).toBe(200);
    expect(screenshotRes.headers.get("content-type")).toBe("image/png");
    expect(screenshotRes.headers.get("cache-control")).toBe(
      "public, max-age=86400, stale-while-revalidate=604800",
    );
  });

  it("returns 404 instead of SPA index.html when /sw.js or /workbox-*.js is absent", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "namesis-sw-missing-"));
    tempDirs.push(tempDir);
    writeFileSync(join(tempDir, "index.html"), "<!DOCTYPE html><html><body>SPA</body></html>");

    const started = await startTestServer(tempDir);
    activeServer = started.server;

    for (const missingPath of ["/sw.js", "/workbox-deadbeef.js"]) {
      const res = await fetch(`${started.baseUrl}${missingPath}`);
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).not.toContain("<!DOCTYPE");
    }
  });

  it("configures /sw.js and /workbox-*.js no-cache headers, /api/* no-store, and SPA rewrite exclusions in vercel.json", () => {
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

    expect(findHeader("/manifest.webmanifest", "Content-Type")).toBe(
      "application/manifest+json; charset=utf-8",
    );
    expect(findHeader("/manifest.webmanifest", "Cache-Control")).toBe("public, max-age=3600");
    expect(findHeader("/manifest.en.webmanifest", "Content-Type")).toBe(
      "application/manifest+json; charset=utf-8",
    );
    expect(findHeader("/manifest.en.webmanifest", "Cache-Control")).toBe("public, max-age=3600");
    expect(findHeader("/sw.js", "Cache-Control")).toBe("no-cache");
    expect(findHeader("/sw.js", "Content-Type")).toBe("application/javascript; charset=utf-8");
    expect(findHeader("/workbox-(.*)\\.js", "Cache-Control")).toBe("no-cache");
    expect(findHeader("/api/(.*)", "Cache-Control")).toBe("no-store");
    expect(findHeader("/screenshots/(.*)", "Cache-Control")).toBe(
      "public, max-age=86400, stale-while-revalidate=604800",
    );

    const spaRewrite = vercelConfig.rewrites?.find((rule) => rule.destination === "/index.html");
    expect(spaRewrite).toBeDefined();
    const rewriteRegex = new RegExp(`^${spaRewrite!.source}$`);
    expect(rewriteRegex.test("/sw.js")).toBe(false);
    expect(rewriteRegex.test("/workbox-35e397ac.js")).toBe(false);
    expect(rewriteRegex.test("/workbox.js")).toBe(false);
    expect(rewriteRegex.test("/api/health")).toBe(false);
    expect(rewriteRegex.test("/")).toBe(true);
  });
});

describe("src/main.ts service worker registration guards", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not register a service worker under Vitest or when navigator.serviceWorker is unavailable", async () => {
    const { canRegisterServiceWorker, registerAppServiceWorker } = await import("../src/main.js");
    expect(canRegisterServiceWorker()).toBe(false);
    await expect(registerAppServiceWorker()).resolves.toBeNull();

    // Even when allowInTest is true, Node has no window/navigator.serviceWorker
    expect(canRegisterServiceWorker({ allowInTest: true })).toBe(false);
    await expect(registerAppServiceWorker({ allowInTest: true })).resolves.toBeNull();
  });

  it("registers /sw.js with updateViaCache: none and coordinates SKIP_WAITING on preload error without forcing mid-game reloads", () => {
    const mainSource = readFileSync(MAIN_TS_PATH, "utf8");
    expect(mainSource).toContain('updateViaCache: "none"');
    expect(mainSource).toContain('postMessage({ type: "SKIP_WAITING" })');
    expect(mainSource).not.toContain("controllerchange");
  });
});
