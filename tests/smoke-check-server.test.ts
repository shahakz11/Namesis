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

function makeHealthyFetch(): typeof fetch {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.endsWith("/api/health") && method === "GET") {
      return makeJsonResponse({
        ok: true,
        status: "ok",
        store: { type: "memory", ready: true },
      });
    }

    if (url.endsWith("/api/ready") && method === "GET") {
      return makeJsonResponse({
        ok: true,
        status: "ok",
        store: { type: "memory", ready: true },
      });
    }

    if (url.endsWith("/") && method === "HEAD") {
      return new Response(null, {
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

    it("parses default local mode and remote mode CLI arguments", () => {
      const localOpts = parseCliArgs([]);
      expect(localOpts.url).toBeNull();
      expect(localOpts.retries).toBeGreaterThan(0);
      expect(localOpts.retryDelayMs).toBeGreaterThan(0);
      expect(localOpts.timeoutMs).toBeGreaterThan(0);

      const remoteOpts = parseCliArgs([
        "--url",
        "https://namesis.example.run.app/",
        "--retries",
        "5",
        "--retry-delay-ms=1000",
        "--timeout-ms",
        "4000",
      ]);
      expect(remoteOpts.url).toBe("https://namesis.example.run.app");
      expect(remoteOpts.retries).toBe(5);
      expect(remoteOpts.retryDelayMs).toBe(1000);
      expect(remoteOpts.timeoutMs).toBe(4000);
    });

    it("rejects unknown or malformed flags", () => {
      expect(() => parseCliArgs(["--url"])).toThrow(/Missing value for --url/);
      expect(() => parseCliArgs(["--retries", "0"])).toThrow(/positive integer/);
      expect(() => parseCliArgs(["--unknown-flag"])).toThrow(/Unknown argument/);
    });
  });

  describe("verifyServerEndpoints", () => {
    it("passes when /api/health, /api/ready, and HEAD / satisfy all assertions", async () => {
      const fetchImpl = makeHealthyFetch();
      const result = await verifyServerEndpoints("https://namesis.example.run.app", { fetchImpl });

      expect(result.health.ok).toBe(true);
      expect(result.ready.store?.ready).toBe(true);
      expect(result.root.status).toBe(200);
      expect(result.root.contentType).toContain("text/html");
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
        expect(result.health.ok).toBe(true);
        expect(result.ready.store?.ready).toBe(true);
        expect(result.root.contentType).toContain("text/html");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
