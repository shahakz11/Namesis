// @vitest-environment node
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAppServer, DEFAULT_MAX_BODY_BYTES } from "./index.js";
import { MAX_REQUEST_BODY_BYTES, resetMemoryStoreForTests } from "./room.js";

async function startTestServer(): Promise<{ server: Server; port: number; baseUrl: string }> {
  const server = createAppServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return { server, port: address.port, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function stopTestServer(server: Server | null): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

interface StreamingRejectionResult {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly bodyText: string;
  readonly rejectedBeforeEnd: boolean;
}

function testStreamingRejection(
  port: number,
  path: string,
  totalBytes: number,
  delayBeforeEndMs: number,
  options?: { readonly method?: string; readonly headers?: Record<string, string> },
): Promise<StreamingRejectionResult> {
  return new Promise((resolve, reject) => {
    let ended = false;
    let settled = false;
    let endTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: StreamingRejectionResult): void => {
      if (settled) return;
      settled = true;
      if (endTimer) clearTimeout(endTimer);
      resolve(result);
    };

    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      if (endTimer) clearTimeout(endTimer);
      reject(err);
    };

    const requestHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      ...options?.headers,
    };
    if (!("Content-Length" in requestHeaders) && !("Transfer-Encoding" in requestHeaders)) {
      requestHeaders["Transfer-Encoding"] = "chunked";
    }

    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: options?.method ?? "POST",
        headers: requestHeaders,
      },
      (res) => {
        const rejectedBeforeEnd = !ended;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          finish({
            status: res.statusCode ?? 0,
            headers: res.headers,
            bodyText: Buffer.concat(chunks).toString("utf8"),
            rejectedBeforeEnd,
          });
        });
        res.on("error", fail);
      },
    );

    req.on("error", (err) => {
      // Once the server rejects and closes the connection mid-stream, the client
      // socket may emit ECONNRESET/EPIPE on pending writes; ignore if already settled.
      if (!settled) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ECONNRESET" && code !== "EPIPE") {
          fail(err);
        }
      }
    });

    if (totalBytes > 0) {
      const chunkSize = 16 * 1024;
      const chunk = Buffer.alloc(chunkSize, " ");
      let remaining = totalBytes;
      while (remaining > 0) {
        const toWrite = Math.min(chunkSize, remaining);
        req.write(toWrite === chunkSize ? chunk : chunk.subarray(0, toWrite));
        remaining -= toWrite;
      }
    } else {
      req.flushHeaders();
    }

    endTimer = setTimeout(() => {
      ended = true;
      if (!req.destroyed && !req.writableEnded) {
        req.end();
      }
    }, delayBeforeEndMs);
  });
}

describe("server/index HTTP request body limits and method enforcement", () => {
  let server: Server | null = null;
  let port = 0;
  let baseUrl = "";

  beforeEach(async () => {
    resetMemoryStoreForTests();
    const started = await startTestServer();
    server = started.server;
    port = started.port;
    baseUrl = started.baseUrl;
  });

  afterEach(async () => {
    await stopTestServer(server);
    server = null;
    resetMemoryStoreForTests();
  });

  it("defines a safe non-zero default request body byte limit", () => {
    expect(DEFAULT_MAX_BODY_BYTES).toBeGreaterThan(0);
    expect(DEFAULT_MAX_BODY_BYTES).toBeLessThanOrEqual(MAX_REQUEST_BODY_BYTES);
  });

  it("rejects chunked POST /api/room exceeding MAX_REQUEST_BODY_BYTES mid-stream with 413", async () => {
    const res = await testStreamingRejection(port, "/api/room", 512 * 1024, 500);

    expect(res.status).toBe(413);
    expect(res.rejectedBeforeEnd).toBe(true);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(JSON.parse(res.bodyText)).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });
  });

  it("rejects chunked POST /api/health mid-stream with 405 before buffering body", async () => {
    const res = await testStreamingRejection(port, "/api/health", 512 * 1024, 500);

    expect(res.status).toBe(405);
    expect(res.rejectedBeforeEnd).toBe(true);
    expect(res.headers["allow"]).toBe("GET, HEAD");
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(JSON.parse(res.bodyText)).toEqual({ ok: false, error: "METHOD_NOT_ALLOWED" });
  });

  it("rejects disallowed methods on /api/room mid-stream with 405 before buffering body", async () => {
    const putRes = await testStreamingRejection(port, "/api/room", 64 * 1024, 500, {
      method: "PUT",
    });

    expect(putRes.status).toBe(405);
    expect(putRes.rejectedBeforeEnd).toBe(true);
    expect(putRes.headers["allow"]).toBe("POST");
    expect(putRes.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(putRes.bodyText)).toEqual({ ok: false, error: "METHOD_NOT_ALLOWED" });

    const headRes = await fetch(`${baseUrl}/api/room`, { method: "HEAD" });
    expect(headRes.status).toBe(405);
    expect(headRes.headers.get("allow")).toBe("POST");
    expect(await headRes.text()).toBe("");
  });

  it("rejects oversized Content-Length on POST /api/room immediately before reading chunks", async () => {
    const res = await testStreamingRejection(port, "/api/room", 0, 500, {
      headers: {
        "Content-Length": String(MAX_REQUEST_BODY_BYTES + 1),
      },
    });

    expect(res.status).toBe(413);
    expect(res.rejectedBeforeEnd).toBe(true);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(res.bodyText)).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });
  });

  it("preserves valid POST /api/room actions and per-action limits (16 KiB standard, 256 KiB host_broadcast)", async () => {
    const openRes = await fetch(`${baseUrl}/api/room`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "host_open",
        code: "LIM01",
        hostToken: "host-token-lim01",
      }),
    });
    expect(openRes.status).toBe(200);

    // Standard action > 16 KiB is still rejected with 413 by server/room.ts
    const oversizedStandardRes = await fetch(`${baseUrl}/api/room`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "host_open",
        code: "LIM02",
        hostToken: "x".repeat(20 * 1024),
      }),
    });
    expect(oversizedStandardRes.status).toBe(413);
    expect(await oversizedStandardRes.json()).toEqual({ ok: false, error: "PAYLOAD_TOO_LARGE" });

    // host_broadcast > 16 KiB and <= 256 KiB succeeds through the HTTP adapter
    const broadcastRes = await fetch(`${baseUrl}/api/room`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "host_broadcast",
        code: "LIM01",
        hostToken: "host-token-lim01",
        room: {
          code: "LIM01",
          phase: "lobby",
          padding: "p".repeat(32 * 1024),
        },
      }),
    });
    expect(broadcastRes.status).toBe(200);
    expect(await broadcastRes.json()).toMatchObject({ ok: true });
  });
});
