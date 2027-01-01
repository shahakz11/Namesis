// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  normalizeBaseUrl,
  parseCliArgs,
  runLocalSmokeCheck,
  runSmokeCheck,
  verifyServerEndpoints,
  verifyWithRetries,
} from "../scripts/smoke-check-server.mjs";

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

const SAMPLE_ROBOTS_TXT = [
  "User-agent: *",
  "Allow: /",
  "Disallow: /api/",
  "",
  "Sitemap: https://namesis.netlify.app/sitemap.xml",
  "",
].join("\n");

const SAMPLE_SITEMAP_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
  "  <url>",
  "    <loc>https://namesis.netlify.app/</loc>",
  '    <xhtml:link rel="alternate" hreflang="he-IL" href="https://namesis.netlify.app/" />',
  '    <xhtml:link rel="alternate" hreflang="en" href="https://namesis.netlify.app/?lang=en" />',
  "  </url>",
  "  <url>",
  "    <loc>https://namesis.netlify.app/?lang=en</loc>",
  '    <xhtml:link rel="alternate" hreflang="he-IL" href="https://namesis.netlify.app/" />',
  '    <xhtml:link rel="alternate" hreflang="en" href="https://namesis.netlify.app/?lang=en" />',
  "  </url>",
  "</urlset>",
].join("\n");

const SAMPLE_ENGLISH_HTML = [
  "<!DOCTYPE html>",
  '<html lang="en" dir="ltr">',
  "<head>",
  '<link rel="canonical" href="https://namesis.netlify.app/?lang=en" />',
  '<meta property="og:image" content="https://namesis.netlify.app/og-image-en.jpg" />',
  "</head>",
  "<body>Namesis</body>",
  "</html>",
].join("");

const SAMPLE_DAILY_HTML = [
  "<!DOCTYPE html>",
  '<html lang="en" dir="ltr">',
  "<head>",
  "<title>Namesis Daily (2026-12-31) — Beat Maya&#39;s 420 pts!</title>",
  '<meta property="og:description" content="Maya scored 420 points in the U.S. Daily Challenge (2026-12-31)." />',
  '<meta property="og:url" content="https://namesis.netlify.app/?daily=2026-12-31&amp;c=US&amp;target=420&amp;by=Maya" />',
  '<meta property="og:image" content="https://namesis.netlify.app/og-image-en.jpg" />',
  "</head>",
  "<body>Namesis</body>",
  "</html>",
].join("");

function makeHealthyFetch(): typeof fetch {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const parsed = new URL(url);

    if (parsed.pathname === "/api/health" && method === "GET") {
      return makeJsonResponse({
        ok: true,
        status: "ok",
        store: { type: "memory", ready: true },
      });
    }

    if (parsed.pathname === "/api/ready" && method === "GET") {
      return makeJsonResponse({
        ok: true,
        status: "ok",
        store: { type: "memory", ready: true },
      });
    }

    if (parsed.pathname === "/" && parsed.search === "" && method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    if (parsed.pathname === "/api/room" && method === "POST") {
      const payload = JSON.parse(String(init?.body ?? "{}")) as { action?: string };
      if (payload.action === "host_open") {
        return makeJsonResponse({ ok: true });
      }
      if (payload.action === "host_poll") {
        return makeJsonResponse({ ok: true, messages: [], presence: {} });
      }
      if (payload.action === "host_close") {
        return makeJsonResponse({ ok: true, closed: true });
      }
    }

    if (parsed.pathname === "/api/room/stream" && method === "POST") {
      return new Response('event: connected\ndata: {"ok":true,"role":"host"}\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });
    }

    if (parsed.pathname === "/robots.txt" && method === "GET") {
      return new Response(SAMPLE_ROBOTS_TXT, {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    if (parsed.pathname === "/sitemap.xml" && method === "GET") {
      return new Response(SAMPLE_SITEMAP_XML, {
        status: 200,
        headers: { "content-type": "application/xml; charset=utf-8" },
      });
    }

    if (parsed.pathname === "/" && parsed.search === "?lang=en" && method === "GET") {
      return new Response(SAMPLE_ENGLISH_HTML, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    if (
      parsed.pathname === "/" &&
      parsed.search === "?daily=2026-12-31&c=US&target=420&by=Maya" &&
      method === "GET"
    ) {
      return new Response(SAMPLE_DAILY_HTML, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    return new Response("Not Found", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("scripts/smoke-check-server.mjs", () => {
  describe("normalizeBaseUrl and parseCliArgs", () => {
    it("normalizes trailing slashes and accepts http/https URLs", () => {
      expect(normalizeBaseUrl("https://namesis.run.app/")).toBe("https://namesis.run.app");
      expect(normalizeBaseUrl("http://127.0.0.1:8080///")).toBe("http://127.0.0.1:8080");
      expect(() => normalizeBaseUrl("ftp://namesis.run.app")).toThrow(/Unsupported URL protocol/);
      expect(() => normalizeBaseUrl("not-a-url")).toThrow(/Invalid --url value/);
    });

    it("parses default local mode, remote mode, and --seo-only CLI arguments", () => {
      const localOpts = parseCliArgs([]);
      expect(localOpts.url).toBeNull();
      expect(localOpts.seoOnly).toBe(false);
      expect(localOpts.expectedStoreType).toBeNull();
      expect(localOpts.retries).toBeGreaterThan(0);
      expect(localOpts.retryDelayMs).toBeGreaterThan(0);
      expect(localOpts.timeoutMs).toBeGreaterThan(0);

      const remoteOpts = parseCliArgs([
        "--url",
        "https://namesis.example.run.app/",
        "--expected-store-type",
        "redis",
        "--retries",
        "5",
        "--retry-delay-ms=1000",
        "--timeout-ms",
        "4000",
        "--seo-only",
      ]);
      expect(remoteOpts.url).toBe("https://namesis.example.run.app");
      expect(remoteOpts.seoOnly).toBe(true);
      expect(remoteOpts.expectedStoreType).toBe("redis");
      expect(remoteOpts.retries).toBe(5);
      expect(remoteOpts.retryDelayMs).toBe(1000);
      expect(remoteOpts.timeoutMs).toBe(4000);

      const eqOpts = parseCliArgs(["--expected-store-type=redis"]);
      expect(eqOpts.expectedStoreType).toBe("redis");
    });

    it("rejects unknown or malformed flags", () => {
      expect(() => parseCliArgs(["--url"])).toThrow(/Missing value for --url/);
      expect(() => parseCliArgs(["--expected-store-type"])).toThrow(
        /Missing value for --expected-store-type/,
      );
      expect(() => parseCliArgs(["--expected-store-type="])).toThrow(
        /Missing value for --expected-store-type/,
      );
      expect(() => parseCliArgs(["--retries", "0"])).toThrow(/positive integer/);
      expect(() => parseCliArgs(["--unknown-flag"])).toThrow(/Unknown argument/);
    });
  });

  describe("verifyServerEndpoints", () => {
    it("passes when /api/health, /api/ready, HEAD /, and POST /api/room satisfy all assertions", async () => {
      const roomRequests: Array<{ action: string; code: string; hostToken: string }> = [];
      const baseHealthyFetch = makeHealthyFetch();
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/api/room")) {
          roomRequests.push(
            JSON.parse(String(init?.body ?? "{}")) as {
              action: string;
              code: string;
              hostToken: string;
            },
          );
        }
        return await baseHealthyFetch(input, init);
      }) as unknown as typeof fetch;

      const result = await verifyServerEndpoints("https://namesis.example.run.app", { fetchImpl });

      expect(result.health?.ok).toBe(true);
      expect(result.ready?.store?.ready).toBe(true);
      expect(result.root.status).toBe(200);
      expect(result.root.contentType).toContain("text/html");
      expect(result.room).toEqual({ ok: true, closed: true });
      expect(result.roomStream?.status).toBe(200);
      expect(result.roomStream?.contentType).toContain("text/event-stream");
      expect(result.seo.robots.status).toBe(200);
      expect(result.seo.sitemap.status).toBe(200);
      expect(result.seo.englishHtml.status).toBe(200);
      expect(result.seo.dailyPreview.status).toBe(200);
      expect(roomRequests.map((r) => r.action)).toEqual(["host_open", "host_poll", "host_close"]);
      expect(roomRequests[0]?.code).toMatch(/^[A-Z0-9]{8}$/);
      expect(roomRequests[1]?.code).toBe(roomRequests[0]?.code);
      expect(roomRequests[2]?.code).toBe(roomRequests[0]?.code);
      expect(roomRequests[0]?.hostToken).toBeTruthy();
      expect(roomRequests[1]?.hostToken).toBe(roomRequests[0]?.hostToken);
      expect(roomRequests[2]?.hostToken).toBe(roomRequests[0]?.hostToken);
    });

    it("fails when /api/health returns store.ready: false", async () => {
      const fetchImpl = vi.fn(async () =>
        makeJsonResponse({ ok: true, status: "ok", store: { ready: false } }),
      ) as unknown as typeof fetch;

      await expect(
        verifyServerEndpoints("https://namesis.example.run.app", { fetchImpl }),
      ).rejects.toThrow(/GET \/api\/health expected store\.ready === true/);
    });

    it("fails when /api/ready returns HTTP 503", async () => {
      const fetchImpl = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/api/health")) {
          return makeJsonResponse({ ok: true, status: "ok", store: { ready: true } });
        }
        return makeJsonResponse({ ok: false, status: "degraded", store: { ready: false } }, 503);
      }) as unknown as typeof fetch;

      await expect(
        verifyServerEndpoints("https://namesis.example.run.app", { fetchImpl }),
      ).rejects.toThrow(/GET \/api\/ready returned HTTP 503/);
    });

    it("fails when HEAD / returns a non-HTML content type", async () => {
      const fetchImpl = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/api/health") || url.endsWith("/api/ready")) {
          return makeJsonResponse({ ok: true, status: "ok", store: { ready: true } });
        }
        return new Response(null, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;

      await expect(
        verifyServerEndpoints("https://namesis.example.run.app", { fetchImpl }),
      ).rejects.toThrow(/HEAD \/ expected text\/html content-type/);
    });

    it("fails when POST /api/room host_open fails without calling host_close", async () => {
      const roomActions: string[] = [];
      const baseHealthyFetch = makeHealthyFetch();
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/room")) {
          const payload = JSON.parse(String(init?.body ?? "{}")) as { action: string };
          roomActions.push(payload.action);
          return makeJsonResponse({ ok: false, error: "STORAGE_UNAVAILABLE" }, 503);
        }
        return await baseHealthyFetch(input, init);
      }) as unknown as typeof fetch;

      await expect(
        verifyServerEndpoints("https://namesis.example.run.app", { fetchImpl }),
      ).rejects.toThrow(/POST \/api\/room \(host_open\) returned HTTP 503/);
      expect(roomActions).toEqual(["host_open"]);
    });

    it("attempts host_close cleanup in finally when host_poll fails and propagates the poll error", async () => {
      const roomActions: string[] = [];
      const baseHealthyFetch = makeHealthyFetch();
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/room")) {
          const payload = JSON.parse(String(init?.body ?? "{}")) as { action: string };
          roomActions.push(payload.action);
          if (payload.action === "host_poll") {
            return makeJsonResponse({ ok: false, error: "ROOM_NOT_FOUND" }, 404);
          }
        }
        return await baseHealthyFetch(input, init);
      }) as unknown as typeof fetch;

      await expect(
        verifyServerEndpoints("https://namesis.example.run.app", { fetchImpl }),
      ).rejects.toThrow(/POST \/api\/room \(host_poll\) returned HTTP 404/);
      expect(roomActions).toEqual(["host_open", "host_poll", "host_close"]);
    });

    it("propagates host_close failure when host_open and host_poll succeed", async () => {
      const roomActions: string[] = [];
      const baseHealthyFetch = makeHealthyFetch();
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/room")) {
          const payload = JSON.parse(String(init?.body ?? "{}")) as { action: string };
          roomActions.push(payload.action);
          if (payload.action === "host_close") {
            return makeJsonResponse({ ok: false, error: "STORAGE_ERROR" }, 500);
          }
        }
        return await baseHealthyFetch(input, init);
      }) as unknown as typeof fetch;

      await expect(
        verifyServerEndpoints("https://namesis.example.run.app", { fetchImpl }),
      ).rejects.toThrow(/POST \/api\/room \(host_close\) returned HTTP 500/);
      expect(roomActions).toEqual(["host_open", "host_poll", "host_close"]);
    });

    it("supports seoOnly mode by skipping /api/* endpoints while validating crawl and social preview routes", async () => {
      const requestedUrls: string[] = [];
      const baseHealthyFetch = makeHealthyFetch();
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        requestedUrls.push(url);
        return await baseHealthyFetch(input, init);
      }) as unknown as typeof fetch;

      const result = await verifyServerEndpoints("https://namesis.netlify.app", {
        fetchImpl,
        seoOnly: true,
      });

      expect(result.health).toBeNull();
      expect(result.ready).toBeNull();
      expect(result.room).toBeNull();
      expect(result.roomStream).toBeNull();
      expect(result.root.status).toBe(200);
      expect(result.seo.robots.status).toBe(200);
      expect(result.seo.sitemap.status).toBe(200);
      expect(result.seo.englishHtml.status).toBe(200);
      expect(result.seo.dailyPreview.status).toBe(200);
      expect(requestedUrls.some((u) => u.includes("/api/"))).toBe(false);
    });

    it("fails when /robots.txt is missing the canonical Sitemap directive", async () => {
      const baseHealthyFetch = makeHealthyFetch();
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/robots.txt")) {
          return new Response("User-agent: *\nAllow: /\nDisallow: /api/\n", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }
        return await baseHealthyFetch(input, init);
      }) as unknown as typeof fetch;

      await expect(
        verifyServerEndpoints("https://namesis.netlify.app", { fetchImpl, seoOnly: true }),
      ).rejects.toThrow(/GET \/robots\.txt missing canonical "Sitemap:/);
    });

    it("fails when /sitemap.xml returns HTML instead of XML", async () => {
      const baseHealthyFetch = makeHealthyFetch();
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/sitemap.xml")) {
          return new Response("<!DOCTYPE html><html></html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        return await baseHealthyFetch(input, init);
      }) as unknown as typeof fetch;

      await expect(
        verifyServerEndpoints("https://namesis.netlify.app", { fetchImpl, seoOnly: true }),
      ).rejects.toThrow(/GET \/sitemap\.xml expected application\/xml content-type/);
    });

    it("fails when /?lang=en returns static Hebrew HTML instead of localized English metadata", async () => {
      const baseHealthyFetch = makeHealthyFetch();
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/?lang=en")) {
          return new Response('<html lang="he" dir="rtl"><head></head></html>', {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        return await baseHealthyFetch(input, init);
      }) as unknown as typeof fetch;

      await expect(
        verifyServerEndpoints("https://namesis.netlify.app", { fetchImpl, seoOnly: true }),
      ).rejects.toThrow(/GET \/\?lang=en expected <html lang="en" dir="ltr">/);
    });

    it("fails when /?daily=... does not rewrite social preview metadata", async () => {
      const baseHealthyFetch = makeHealthyFetch();
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("?daily=")) {
          return new Response(
            '<html lang="he" dir="rtl"><head><title>Namesis</title></head></html>',
            {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            },
          );
        }
        return await baseHealthyFetch(input, init);
      }) as unknown as typeof fetch;

      await expect(
        verifyServerEndpoints("https://namesis.netlify.app", { fetchImpl, seoOnly: true }),
      ).rejects.toThrow(/expected rewritten <title> referencing Maya and 420/);
    });

    it("fails when expectedStoreType does not match /api/ready store.type and passes when it matches", async () => {
      const memoryFetch = makeHealthyFetch();
      await expect(
        verifyServerEndpoints("https://namesis.example.run.app", {
          fetchImpl: memoryFetch,
          expectedStoreType: "redis",
        }),
      ).rejects.toThrow(/GET \/api\/ready expected store\.type === "redis", got "memory"/);

      const redisFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/ready")) {
          return makeJsonResponse({
            ok: true,
            status: "ok",
            store: { type: "redis", ready: true },
          });
        }
        return await memoryFetch(input, init);
      }) as unknown as typeof fetch;

      const result = await verifyServerEndpoints("https://namesis.example.run.app", {
        fetchImpl: redisFetch,
        expectedStoreType: "redis",
      });
      expect(result.ready?.store?.type).toBe("redis");
      expect(result.roomStream?.status).toBe(200);
    });

    it("fails when POST /api/room/stream does not return an SSE stream and still closes the temporary room", async () => {
      const roomActions: string[] = [];
      const baseHealthyFetch = makeHealthyFetch();
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/room")) {
          const payload = JSON.parse(String(init?.body ?? "{}")) as { action: string };
          roomActions.push(payload.action);
        }
        if (url.endsWith("/api/room/stream")) {
          return makeJsonResponse({ ok: true });
        }
        return await baseHealthyFetch(input, init);
      }) as unknown as typeof fetch;

      await expect(
        verifyServerEndpoints("https://namesis.example.run.app", { fetchImpl }),
      ).rejects.toThrow(/POST \/api\/room\/stream expected text\/event-stream content-type/);
      expect(roomActions).toEqual(["host_open", "host_poll", "host_close"]);
    });

    it("aborts the POST /api/room/stream request signal cleanly after reading the connected SSE frame", async () => {
      let streamSignal: AbortSignal | null = null;
      const baseHealthyFetch = makeHealthyFetch();
      const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/room/stream")) {
          streamSignal = init?.signal ?? null;
        }
        return await baseHealthyFetch(input, init);
      }) as unknown as typeof fetch;

      const result = await verifyServerEndpoints("https://namesis.example.run.app", { fetchImpl });
      expect(result.roomStream?.status).toBe(200);
      expect(streamSignal).not.toBeNull();
      expect((streamSignal as unknown as AbortSignal).aborted).toBe(true);
    });
  });

  describe("verifyWithRetries and remote mode", () => {
    it("retries transient cold-start failures and succeeds within the retry budget", async () => {
      let healthCalls = 0;
      const healthyFetch = makeHealthyFetch();
      const flakyFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/health")) {
          healthCalls += 1;
          if (healthCalls < 3) {
            return new Response("Starting", { status: 503 });
          }
        }
        return await healthyFetch(input, init);
      }) as unknown as typeof fetch;

      const sleep = vi.fn(async () => {});
      const logger = { log: vi.fn() };

      const result = await runSmokeCheck({
        url: "https://namesis.example.run.app/",
        retries: 4,
        retryDelayMs: 10,
        fetchImpl: flakyFetch,
        sleep,
        logger,
      });

      expect(result.mode).toBe("remote");
      expect(result.attempts).toBe(3);
      expect(sleep).toHaveBeenCalledTimes(2);
    });

    it("fails after exhausting bounded retries", async () => {
      const failingFetch = vi.fn(
        async () => new Response("Unavailable", { status: 503 }),
      ) as unknown as typeof fetch;
      const sleep = vi.fn(async () => {});
      const logger = { log: vi.fn() };

      await expect(
        verifyWithRetries("https://namesis.example.run.app", {
          retries: 3,
          retryDelayMs: 5,
          fetchImpl: failingFetch,
          sleep,
          logger,
        }),
      ).rejects.toThrow(/after 3 attempt\(s\)/);
      expect(sleep).toHaveBeenCalledTimes(2);
    });
  });

  describe("runLocalSmokeCheck", () => {
    it("fails clearly when the compiled server entrypoint does not exist", async () => {
      await expect(
        runLocalSmokeCheck({
          serverEntry: "/nonexistent/path/dist-server/server/index.js",
          logger: { log: vi.fn() },
        }),
      ).rejects.toThrow(/Compiled server entrypoint not found/);
    });

    it("fails fast with stderr when the child server exits prematurely", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "namesis-smoke-crash-"));
      const entryPath = join(tempDir, "crash.mjs");
      writeFileSync(entryPath, 'console.error("simulated missing dependency"); process.exit(1);\n');

      try {
        await expect(
          runLocalSmokeCheck({
            serverEntry: entryPath,
            retries: 5,
            retryDelayMs: 50,
            logger: { log: vi.fn() },
          }),
        ).rejects.toThrow(/simulated missing dependency/);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("boots a local HTTP server on an ephemeral PORT, verifies all routes, and terminates it", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "namesis-smoke-ok-"));
      const entryPath = join(tempDir, "server.mjs");
      writeFileSync(
        entryPath,
        `import { createServer } from "node:http";
const port = Number(process.env.PORT);
const server = createServer((req, res) => {
  if (req.url === "/api/health" || req.url === "/api/ready") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, status: "ok", store: { ready: true } }));
    return;
  }
  if (req.url === "/" && req.method === "HEAD") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end();
    return;
  }
  if (req.url === "/api/room" && req.method === "POST") {
    let rawBody = "";
    req.on("data", (chunk) => {
      rawBody += chunk;
    });
    req.on("end", () => {
      const payload = JSON.parse(rawBody || "{}");
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      if (payload.action === "host_open") {
        res.end(JSON.stringify({ ok: true }));
      } else if (payload.action === "host_poll") {
        res.end(JSON.stringify({ ok: true, messages: [], presence: {} }));
      } else if (payload.action === "host_close") {
        res.end(JSON.stringify({ ok: true, closed: true }));
      } else {
        res.end(JSON.stringify({ ok: false }));
      }
    });
    return;
  }
  if (req.url === "/api/room/stream" && req.method === "POST") {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    res.write('event: connected\\ndata: {"ok":true,"role":"host"}\\n\\n');
    req.on("close", () => {
      res.end();
    });
    return;
  }
  if (req.url === "/robots.txt" && req.method === "GET") {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("User-agent: *\\nAllow: /\\nDisallow: /api/\\nSitemap: https://namesis.netlify.app/sitemap.xml\\n");
    return;
  }
  if (req.url === "/sitemap.xml" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/xml; charset=utf-8" });
    res.end('<urlset><url><loc>https://namesis.netlify.app/</loc><xhtml:link rel="alternate" hreflang="he-IL" href="https://namesis.netlify.app/" /><xhtml:link rel="alternate" hreflang="en" href="https://namesis.netlify.app/?lang=en" /></url></urlset>');
    return;
  }
  if (req.url === "/?lang=en" && req.method === "GET") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<!DOCTYPE html><html lang="en" dir="ltr"><head><link rel="canonical" href="https://namesis.netlify.app/?lang=en" /><meta property="og:image" content="https://namesis.netlify.app/og-image-en.jpg" /></head></html>');
    return;
  }
  if (req.url === "/?daily=2026-12-31&c=US&target=420&by=Maya" && req.method === "GET") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<!DOCTYPE html><html lang="en" dir="ltr"><head><title>Namesis Daily — Beat Maya 420</title><meta property="og:description" content="Maya scored 420 points" /><meta property="og:url" content="https://namesis.netlify.app/?daily=2026-12-31&amp;c=US&amp;target=420&amp;by=Maya" /><meta property="og:image" content="https://namesis.netlify.app/og-image-en.jpg" /></head></html>');
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, "127.0.0.1");
`,
      );

      try {
        const result = await runLocalSmokeCheck({
          serverEntry: entryPath,
          retries: 20,
          retryDelayMs: 50,
          logger: { log: vi.fn() },
        });
        expect(result.mode).toBe("local");
        expect(result.health?.ok).toBe(true);
        expect(result.ready?.store?.ready).toBe(true);
        expect(result.root.contentType).toContain("text/html");
        expect(result.room).toEqual({ ok: true, closed: true });
        expect(result.seo.robots.status).toBe(200);
        expect(result.seo.sitemap.status).toBe(200);
        expect(result.seo.englishHtml.status).toBe(200);
        expect(result.seo.dailyPreview.status).toBe(200);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
