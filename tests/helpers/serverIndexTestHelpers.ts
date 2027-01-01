import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppServerOptions, createAppServer } from "../../server/index.js";

export const EXPECTED_PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=()";
export const EXPECTED_ROOT_IMAGE_CACHE = "public, max-age=86400, stale-while-revalidate=604800";

export interface RawHttpResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

export function requestRaw(
  port: number,
  path: string,
  options?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  },
): Promise<RawHttpResponse> {
  return new Promise((resolveResponse, rejectRequest) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: options?.method ?? "GET",
        headers: options?.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolveResponse({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on("error", rejectRequest);
    if (options?.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

export async function startTestServer(
  options?: AppServerOptions,
): Promise<{ server: Server; port: number; baseUrl: string }> {
  const server = createAppServer(options);
  await new Promise<void>((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectReady);
      resolveReady();
    });
  });
  const address = server.address() as AddressInfo;
  return { server, port: address.port, baseUrl: `http://127.0.0.1:${address.port}` };
}

export async function stopTestServer(server: Server | null): Promise<void> {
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

export function createFixtureDist(): string {
  const dir = mkdtempSync(join(tmpdir(), "namesis-server-test-"));
  writeFileSync(join(dir, "index.html"), "<!DOCTYPE html><html><body>Namesis SPA</body></html>");
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "assets", "app-abc123.js"), 'console.log("ok");');
  writeFileSync(join(dir, "favicon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  writeFileSync(join(dir, "icon-192.png"), Buffer.from([137, 80, 78, 71]));
  writeFileSync(join(dir, "icon-512.png"), Buffer.from([137, 80, 78, 71]));
  writeFileSync(join(dir, "apple-touch-icon.png"), Buffer.from([137, 80, 78, 71]));
  writeFileSync(join(dir, "og-image.png"), Buffer.from([137, 80, 78, 71]));
  writeFileSync(join(dir, "og-image.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  writeFileSync(join(dir, "og-image.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  return dir;
}

export interface StreamingRejectionResult {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly bodyText: string;
  readonly rejectedBeforeEnd: boolean;
}

export function testStreamingRejection(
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
