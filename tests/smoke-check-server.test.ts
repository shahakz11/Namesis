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

    if (url.endsWith("/api/room") && method === "POST") {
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

      expect(result.health.ok).toBe(true);
      expect(result.ready.store?.ready).toBe(true);
      expect(result.root.status).toBe(200);
      expect(result.root.contentType).toContain("text/html");
      expect(result.room).toEqual({ ok: true, closed: true });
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
        expect(result.room).toEqual({ ok: true, closed: true });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
