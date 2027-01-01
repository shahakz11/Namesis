// @vitest-environment node
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import socialPreviewHandler, {
  type NetlifyEdgeContext,
} from "../netlify/edge-functions/social-preview.ts";
import { DEFAULT_CANONICAL_ORIGIN, rewriteSocialPreviewHtml } from "../server/socialPreview.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const INDEX_HTML = readFileSync(join(REPO_ROOT, "index.html"), "utf8");
const NETLIFY_TOML_PATH = join(REPO_ROOT, "netlify.toml");

function makeHtmlResponse(
  html = INDEX_HTML,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(html, {
    status: init.status ?? 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      etag: 'W/"static-index"',
      "content-length": String(Buffer.byteLength(html, "utf8")),
      ...(init.headers ?? {}),
    },
  });
}

function setNetlifyEnv(envMap: Record<string, string | undefined> | undefined): () => void {
  const g = globalThis as { Netlify?: { env?: { get(key: string): string | undefined } } };
  const hadNetlify = Object.hasOwn(g, "Netlify");
  const prevNetlify = g.Netlify;

  if (envMap === undefined) {
    delete g.Netlify;
  } else {
    g.Netlify = {
      env: {
        get(key: string) {
          return envMap[key];
        },
      },
    };
  }

  return () => {
    if (hadNetlify) {
      g.Netlify = prevNetlify;
    } else {
      delete g.Netlify;
    }
  };
}

describe("netlify/edge-functions/social-preview.ts", () => {
  const restoreFns: Array<() => void> = [];

  afterEach(() => {
    while (restoreFns.length > 0) {
      const restore = restoreFns.pop();
      restore?.();
    }
  });

  it("passes static root requests straight through to context.next() without rewriting", async () => {
    const upstream = makeHtmlResponse();
    const next = vi.fn(async () => upstream);
    const context: NetlifyEdgeContext = { next };

    const res = await socialPreviewHandler(
      new Request("https://namesis.netlify.app/", { method: "GET" }),
      context,
    );

    expect(next).toHaveBeenCalledTimes(1);
    expect(res).toBe(upstream);
  });

  it("passes unrecognized or invalid query strings straight through without rewriting", async () => {
    const upstream = makeHtmlResponse();
    const next = vi.fn(async () => upstream);

    const res = await socialPreviewHandler(
      new Request("https://namesis.netlify.app/?utm_source=whatsapp&lang=fr"),
      { next },
    );

    expect(next).toHaveBeenCalledTimes(1);
    expect(res).toBe(upstream);
  });

  it("passes non-GET/HEAD requests straight through without rewriting", async () => {
    const upstream = makeHtmlResponse();
    const next = vi.fn(async () => upstream);

    const res = await socialPreviewHandler(
      new Request("https://namesis.netlify.app/?lang=en", { method: "POST" }),
      { next },
    );

    expect(next).toHaveBeenCalledTimes(1);
    expect(res).toBe(upstream);
  });

  it("passes non-HTML or non-200 upstream responses through untouched", async () => {
    const jsonUpstream = new Response('{"ok":true}', {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
    const resJson = await socialPreviewHandler(
      new Request("https://namesis.netlify.app/?lang=en"),
      { next: async () => jsonUpstream },
    );
    expect(resJson).toBe(jsonUpstream);

    const notFoundUpstream = makeHtmlResponse("Not Found", { status: 404 });
    const res404 = await socialPreviewHandler(new Request("https://namesis.netlify.app/?lang=en"), {
      next: async () => notFoundUpstream,
    });
    expect(res404).toBe(notFoundUpstream);
  });

  it("rewrites /?lang=en with English lang/dir, self-referencing canonical, and og-image-en.jpg", async () => {
    restoreFns.push(setNetlifyEnv({}));

    const res = await socialPreviewHandler(new Request("https://namesis.netlify.app/?lang=en"), {
      next: async () => makeHtmlResponse(),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("etag")).toBeNull();
    expect(res.headers.get("content-length")).toBeNull();

    const body = await res.text();
    expect(body).toContain('<html lang="en" dir="ltr">');
    expect(body).toContain(`<link rel="canonical" href="${DEFAULT_CANONICAL_ORIGIN}/?lang=en" />`);
    expect(body).toContain(`${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`);
    expect(body).toContain('href="/manifest.en.webmanifest"');

    // Parity check with shared server rewriter
    const expected = rewriteSocialPreviewHtml(INDEX_HTML, new URLSearchParams("lang=en"));
    expect(body).toBe(expected);
  });

  it("rewrites ?daily=2026-12-31&c=US&target=420&by=Maya with dynamic English social preview metadata", async () => {
    restoreFns.push(setNetlifyEnv({}));
    const query = "daily=2026-12-31&c=US&target=420&by=Maya";

    const res = await socialPreviewHandler(new Request(`https://namesis.netlify.app/?${query}`), {
      next: async () => makeHtmlResponse(),
    });

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('<html lang="en" dir="ltr">');
    expect(body).toContain("Maya");
    expect(body).toContain("420");
    expect(body).toContain(
      `<meta property="og:url" content="${DEFAULT_CANONICAL_ORIGIN}/?daily=2026-12-31&amp;c=US&amp;target=420&amp;by=Maya" />`,
    );
    expect(body).toContain(`${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`);

    const expected = rewriteSocialPreviewHtml(INDEX_HTML, new URLSearchParams(query));
    expect(body).toBe(expected);
  });

  it("rewrites ?preset= and ?room= queries identically to rewriteSocialPreviewHtml", async () => {
    restoreFns.push(setNetlifyEnv({}));

    for (const query of ["preset=3&c=US&n=ChaosPack", "room=ABCD&lang=en"]) {
      const res = await socialPreviewHandler(new Request(`https://namesis.netlify.app/?${query}`), {
        next: async () => makeHtmlResponse(),
      });
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toBe(rewriteSocialPreviewHtml(INDEX_HTML, new URLSearchParams(query)));
    }
  });

  it("rewrites English Solo Challenge links and top-level ?c=GB / ?c=FR links at the edge", async () => {
    restoreFns.push(setNetlifyEnv({}));

    for (const query of [
      "solo=K7M4P2&c=US&r=5&m=classic&target=4200&by=Maya",
      "solo=K7M4P2&c=GB&r=5&m=classic&target=4200",
      "solo=K7M4P2&c=FR&r=7&m=spicy&target=5100",
      "c=GB",
      "c=FR",
    ]) {
      const res = await socialPreviewHandler(new Request(`https://namesis.netlify.app/?${query}`), {
        next: async () => makeHtmlResponse(),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-cache");
      const body = await res.text();
      expect(body).toContain('<html lang="en" dir="ltr">');
      expect(body).toContain(`${DEFAULT_CANONICAL_ORIGIN}/og-image-en.jpg`);
      expect(body).toContain('href="/manifest.en.webmanifest"');
      expect(body).toBe(rewriteSocialPreviewHtml(INDEX_HTML, new URLSearchParams(query)));
    }
  });

  it("honors Netlify.env.get('VITE_CANONICAL_ORIGIN') when configured", async () => {
    restoreFns.push(setNetlifyEnv({ VITE_CANONICAL_ORIGIN: "https://custom.namesis.example" }));

    const res = await socialPreviewHandler(new Request("https://namesis.netlify.app/?lang=en"), {
      next: async () => makeHtmlResponse(),
    });

    const body = await res.text();
    expect(body).toContain(
      '<link rel="canonical" href="https://custom.namesis.example/?lang=en" />',
    );
    expect(body).toContain("https://custom.namesis.example/og-image-en.jpg");
  });

  it("handles HEAD requests for dynamic queries with empty body and clean cache headers", async () => {
    restoreFns.push(setNetlifyEnv(undefined));

    const res = await socialPreviewHandler(
      new Request("https://namesis.netlify.app/?lang=en", { method: "HEAD" }),
      {
        next: async () =>
          new Response(null, {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              etag: 'W/"static-index"',
              "content-length": "3916",
            },
          }),
      },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("etag")).toBeNull();
    expect(res.headers.get("content-length")).toBeNull();
    expect(await res.text()).toBe("");
  });
});

describe("netlify.toml configuration", () => {
  const toml = readFileSync(NETLIFY_TOML_PATH, "utf8");

  function findHeaderBlock(path: string): string {
    const blocks = toml.split("[[headers]]").slice(1);
    const match = blocks.find((block) => block.includes(`for = "${path}"`));
    expect(match, `Expected [[headers]] block for "${path}" in netlify.toml`).toBeDefined();
    return match ?? "";
  }

  function findRedirectBlock(from: string): string {
    const blocks = toml.split("[[redirects]]").slice(1);
    const match = blocks.find((block) => block.includes(`from = "${from}"`));
    expect(match, `Expected [[redirects]] block for "${from}" in netlify.toml`).toBeDefined();
    return match ?? "";
  }

  it("declares Vite build with hidden sourcemap stripping and dist publish directory", () => {
    expect(toml).toContain('publish = "dist"');
    expect(toml).toContain("npm run build");
    expect(toml).toContain("*.map");
    expect(toml).toContain('NODE_VERSION = "22"');
  });

  it("maps the social-preview edge function and excludes static assets and crawl files", () => {
    expect(toml).toContain('function = "social-preview"');
    expect(toml).toContain('path = "/*"');

    const excludedPathMatch = toml.match(/excludedPath\s*=\s*\[([\s\S]*?)\]/);
    expect(excludedPathMatch).not.toBeNull();
    const excludedPathBlock = excludedPathMatch?.[1] ?? "";

    for (const excluded of [
      "/assets/*",
      "/api/*",
      "/robots.txt",
      "/sitemap.xml",
      "/sw.js",
      "/sw-offline-pack.js",
      "/offline-pack.json",
      "/workbox-*.js",
      "/manifest.webmanifest",
      "/manifest.en.webmanifest",
      "/og-image.jpg",
      "/og-image-en.jpg",
    ]) {
      expect(excludedPathBlock).toContain(`"${excluded}"`);
    }
  });

  it("declares security headers and explicit Content-Type headers for crawl and PWA files", () => {
    expect(toml).toContain('X-Content-Type-Options = "nosniff"');
    expect(toml).toContain('X-Frame-Options = "DENY"');
    expect(toml).toContain('Referrer-Policy = "strict-origin-when-cross-origin"');
    expect(toml).toContain('Permissions-Policy = "camera=(), microphone=(), geolocation=()"');
    expect(toml).toContain('Content-Type = "application/xml; charset=utf-8"');
    expect(toml).toContain('Content-Type = "text/plain; charset=utf-8"');
    expect(toml).toContain('Content-Type = "application/manifest+json; charset=utf-8"');
    expect(toml).toContain('Content-Type = "application/javascript; charset=utf-8"');
    expect(toml).toContain('Cache-Control = "no-store"');

    for (const { path, contentType, cacheControl } of [
      {
        path: "/sw.js",
        contentType: "application/javascript; charset=utf-8",
        cacheControl: "no-cache",
      },
      {
        path: "/sw-offline-pack.js",
        contentType: "application/javascript; charset=utf-8",
        cacheControl: "no-cache",
      },
      {
        path: "/offline-pack.json",
        contentType: "application/json; charset=utf-8",
        cacheControl: "no-cache",
      },
      {
        path: "/workbox-*.js",
        contentType: "application/javascript; charset=utf-8",
        cacheControl: "no-cache",
      },
    ]) {
      const headerBlock = findHeaderBlock(path);
      expect(headerBlock).toContain(`Content-Type = "${contentType}"`);
      expect(headerBlock).toContain(`Cache-Control = "${cacheControl}"`);
    }
  });

  it("orders non-SPA 404 exclusions before the /* -> /index.html SPA fallback", () => {
    const spaFallbackIdx = toml.indexOf('to = "/index.html"');
    expect(spaFallbackIdx).toBeGreaterThan(-1);

    for (const excludedPath of [
      "/robots.txt",
      "/sitemap.xml",
      "/api",
      "/api/*",
      "/assets/*",
      "/sw.js",
      "/sw-offline-pack.js",
      "/offline-pack.json",
      "/workbox-*.js",
    ]) {
      const excludedFrom = `from = "${excludedPath}"`;
      const idx = toml.indexOf(excludedFrom);
      expect(idx, `Expected ${excludedFrom} in netlify.toml`).toBeGreaterThan(-1);
      expect(idx, `Expected ${excludedFrom} before SPA fallback`).toBeLessThan(spaFallbackIdx);

      const redirectBlock = findRedirectBlock(excludedPath);
      expect(redirectBlock).toContain('to = "/404.html"');
      expect(redirectBlock).toContain("status = 404");
      expect(redirectBlock).not.toContain("force = true");
    }
  });
});
