#!/usr/bin/env node
/**
 * Runtime smoke check for the compiled Namesis server and deployed Cloud Run URLs.
 *
 * Usage:
 *   Local boot mode (default):
 *     node scripts/smoke-check-server.mjs
 *
 *   Remote URL mode:
 *     node scripts/smoke-check-server.mjs --url https://namesis.example.run.app \
 *       [--expected-store-type redis] [--retries 10] [--retry-delay-ms 2000] [--timeout-ms 5000]
 *
 *   Live-origin SEO-only mode (static/edge host without /api/*):
 *     node scripts/smoke-check-server.mjs --url https://namesis.netlify.app --seo-only
 */

import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEFAULT_SERVER_ENTRY = resolve(REPO_ROOT, "dist-server", "server", "index.js");

const DEFAULT_LOCAL_RETRIES = 30;
const DEFAULT_LOCAL_RETRY_DELAY_MS = 250;
const DEFAULT_LOCAL_TIMEOUT_MS = 5000;

const DEFAULT_REMOTE_RETRIES = 10;
const DEFAULT_REMOTE_RETRY_DELAY_MS = 2000;
const DEFAULT_REMOTE_TIMEOUT_MS = 10000;

const SHUTDOWN_GRACE_MS = 3000;
const MAX_OUTPUT_CHARS = 4000;
const ROOM_CODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const SAMPLE_DAILY_QUERY_PATH = "/?daily=2026-12-31&c=US&target=420&by=Maya";

function parsePositiveInt(rawValue, flagName) {
  const parsed = Number.parseInt(rawValue, 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || String(parsed) !== rawValue.trim()) {
    throw new Error(
      `Invalid value for ${flagName}: expected a positive integer, got ${JSON.stringify(rawValue)}`,
    );
  }
  return parsed;
}

export function normalizeBaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new Error(
      `Invalid --url value ${JSON.stringify(rawUrl)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported URL protocol ${JSON.stringify(parsed.protocol)}; expected http: or https:`,
    );
  }

  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

export function parseCliArgs(argv) {
  let url = null;
  let retries = null;
  let retryDelayMs = null;
  let timeoutMs = null;
  let serverEntry = DEFAULT_SERVER_ENTRY;
  let seoOnly = false;
  let expectedStoreType = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (arg === "--url") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing value for --url");
      }
      url = normalizeBaseUrl(next);
      i += 1;
      continue;
    }

    if (arg.startsWith("--url=")) {
      url = normalizeBaseUrl(arg.slice("--url=".length));
      continue;
    }

    if (arg === "--retries") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --retries");
      }
      retries = parsePositiveInt(next, "--retries");
      i += 1;
      continue;
    }

    if (arg.startsWith("--retries=")) {
      retries = parsePositiveInt(arg.slice("--retries=".length), "--retries");
      continue;
    }

    if (arg === "--retry-delay-ms") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --retry-delay-ms");
      }
      retryDelayMs = parsePositiveInt(next, "--retry-delay-ms");
      i += 1;
      continue;
    }

    if (arg.startsWith("--retry-delay-ms=")) {
      retryDelayMs = parsePositiveInt(arg.slice("--retry-delay-ms=".length), "--retry-delay-ms");
      continue;
    }

    if (arg === "--timeout-ms") {
      const next = argv[i + 1];
      if (!next) {
        throw new Error("Missing value for --timeout-ms");
      }
      timeoutMs = parsePositiveInt(next, "--timeout-ms");
      i += 1;
      continue;
    }

    if (arg.startsWith("--timeout-ms=")) {
      timeoutMs = parsePositiveInt(arg.slice("--timeout-ms=".length), "--timeout-ms");
      continue;
    }

    if (arg === "--entry") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing value for --entry");
      }
      serverEntry = resolve(next);
      i += 1;
      continue;
    }

    if (arg.startsWith("--entry=")) {
      serverEntry = resolve(arg.slice("--entry=".length));
      continue;
    }

    if (arg === "--seo-only") {
      seoOnly = true;
      continue;
    }

    if (arg === "--expected-store-type") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--") || next.trim().length === 0) {
        throw new Error("Missing value for --expected-store-type");
      }
      expectedStoreType = next.trim();
      i += 1;
      continue;
    }

    if (arg.startsWith("--expected-store-type=")) {
      const value = arg.slice("--expected-store-type=".length).trim();
      if (value.length === 0) {
        throw new Error("Missing value for --expected-store-type");
      }
      expectedStoreType = value;
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  const isRemote = url !== null;
  return {
    url,
    serverEntry,
    seoOnly,
    expectedStoreType,
    retries: retries ?? (isRemote ? DEFAULT_REMOTE_RETRIES : DEFAULT_LOCAL_RETRIES),
    retryDelayMs:
      retryDelayMs ?? (isRemote ? DEFAULT_REMOTE_RETRY_DELAY_MS : DEFAULT_LOCAL_RETRY_DELAY_MS),
    timeoutMs: timeoutMs ?? (isRemote ? DEFAULT_REMOTE_TIMEOUT_MS : DEFAULT_LOCAL_TIMEOUT_MS),
  };
}

function appendCapped(current, chunk) {
  const combined = current + chunk;
  if (combined.length <= MAX_OUTPUT_CHARS) {
    return combined;
  }
  return combined.slice(combined.length - MAX_OUTPUT_CHARS);
}

export async function allocateEphemeralPort(host = "127.0.0.1") {
  return await new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.unref();
    probe.once("error", rejectPort);
    probe.listen(0, host, () => {
      const addr = probe.address();
      if (!addr || typeof addr === "string") {
        probe.close(() => {
          rejectPort(new Error("Failed to determine ephemeral TCP port"));
        });
        return;
      }
      const { port } = addr;
      probe.close((closeErr) => {
        if (closeErr) {
          rejectPort(closeErr);
          return;
        }
        resolvePort(port);
      });
    });
  });
}

async function fetchWithTimeout(fetchImpl, targetUrl, init, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  return await fetchImpl(targetUrl, {
    ...init,
    signal,
  });
}

async function checkJsonHealthEndpoint(
  fetchImpl,
  baseUrl,
  path,
  timeoutMs,
  expectedStoreType = null,
) {
  const targetUrl = `${baseUrl}${path}`;
  const response = await fetchWithTimeout(fetchImpl, targetUrl, { method: "GET" }, timeoutMs);
  if (response.status !== 200) {
    throw new Error(`GET ${path} returned HTTP ${response.status} (expected 200)`);
  }

  let body;
  try {
    body = await response.json();
  } catch (err) {
    throw new Error(
      `GET ${path} returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (body === null || typeof body !== "object") {
    throw new Error(`GET ${path} returned non-object JSON payload`);
  }

  if (body.ok !== true) {
    throw new Error(`GET ${path} expected ok === true, got ${JSON.stringify(body.ok)}`);
  }

  if (body.status !== "ok") {
    throw new Error(`GET ${path} expected status === "ok", got ${JSON.stringify(body.status)}`);
  }

  const storeReady =
    body.store !== null && typeof body.store === "object" ? body.store.ready : undefined;
  if (storeReady !== true) {
    throw new Error(`GET ${path} expected store.ready === true, got ${JSON.stringify(storeReady)}`);
  }

  if (expectedStoreType !== null) {
    const storeType =
      body.store !== null && typeof body.store === "object" ? body.store.type : undefined;
    if (storeType !== expectedStoreType) {
      throw new Error(
        `GET ${path} expected store.type === ${JSON.stringify(expectedStoreType)}, got ${JSON.stringify(storeType)}`,
      );
    }
  }

  return body;
}

async function checkRootHeadEndpoint(fetchImpl, baseUrl, timeoutMs) {
  const targetUrl = `${baseUrl}/`;
  const response = await fetchWithTimeout(fetchImpl, targetUrl, { method: "HEAD" }, timeoutMs);
  if (response.status !== 200) {
    throw new Error(`HEAD / returned HTTP ${response.status} (expected 200)`);
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("text/html")) {
    throw new Error(`HEAD / expected text/html content-type, got ${JSON.stringify(contentType)}`);
  }

  return { status: response.status, contentType };
}

function generateSmokeRoomCode() {
  const bytes = randomBytes(8);
  let code = "";
  for (let i = 0; i < 8; i += 1) {
    code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
  }
  return code;
}

async function postRoomAction(fetchImpl, baseUrl, payload, timeoutMs) {
  const targetUrl = `${baseUrl}/api/room`;
  const response = await fetchWithTimeout(
    fetchImpl,
    targetUrl,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    },
    timeoutMs,
  );
  if (response.status !== 200) {
    throw new Error(
      `POST /api/room (${payload.action}) returned HTTP ${response.status} (expected 200)`,
    );
  }

  let body;
  try {
    body = await response.json();
  } catch (err) {
    throw new Error(
      `POST /api/room (${payload.action}) returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (body === null || typeof body !== "object") {
    throw new Error(`POST /api/room (${payload.action}) returned non-object JSON payload`);
  }

  if (body.ok !== true) {
    throw new Error(
      `POST /api/room (${payload.action}) expected ok === true, got ${JSON.stringify(body.ok)}`,
    );
  }

  return body;
}

async function checkRoomStreamHandshake(fetchImpl, baseUrl, code, hostToken, timeoutMs) {
  const targetUrl = `${baseUrl}/api/room/stream`;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`POST /api/room/stream timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref?.();

  let reader = null;
  try {
    const response = await fetchImpl(targetUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify({ role: "host", code, hostToken, afterSeq: 0 }),
      signal: controller.signal,
    });

    if (response.status !== 200) {
      throw new Error(`POST /api/room/stream returned HTTP ${response.status} (expected 200)`);
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("text/event-stream")) {
      throw new Error(
        `POST /api/room/stream expected text/event-stream content-type, got ${JSON.stringify(contentType)}`,
      );
    }

    if (response.body && typeof response.body.getReader === "function") {
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let sawConnected = false;
      while (!sawConnected) {
        const { done, value } = await reader.read();
        if (value) {
          buffer += decoder.decode(value, { stream: !done });
        }
        if (buffer.includes("event: connected")) {
          sawConnected = true;
          break;
        }
        if (done) {
          break;
        }
      }
      if (!sawConnected) {
        throw new Error("POST /api/room/stream closed before emitting connected SSE frame");
      }
    }

    return { status: response.status, contentType };
  } finally {
    clearTimeout(timer);
    if (reader) {
      try {
        await reader.cancel();
      } catch {
        // benign-catch: stream reader may already be closed or aborted
      }
      try {
        reader.releaseLock();
      } catch {
        // benign-catch: reader lock may already be released
      }
    }
    controller.abort();
  }
}

async function checkRoomRoundTrip(fetchImpl, baseUrl, timeoutMs) {
  const code = generateSmokeRoomCode();
  const hostToken = `smoke-${randomUUID()}`;

  await postRoomAction(fetchImpl, baseUrl, { action: "host_open", code, hostToken }, timeoutMs);

  let checksSucceeded = false;
  let roomStream = null;
  let closeError = null;
  try {
    const pollBody = await postRoomAction(
      fetchImpl,
      baseUrl,
      { action: "host_poll", code, hostToken },
      timeoutMs,
    );
    if (!Array.isArray(pollBody.messages)) {
      throw new Error(
        `POST /api/room (host_poll) expected messages array, got ${JSON.stringify(pollBody.messages)}`,
      );
    }
    roomStream = await checkRoomStreamHandshake(fetchImpl, baseUrl, code, hostToken, timeoutMs);
    checksSucceeded = true;
  } finally {
    try {
      const closeBody = await postRoomAction(
        fetchImpl,
        baseUrl,
        { action: "host_close", code, hostToken },
        timeoutMs,
      );
      if (closeBody.closed !== true) {
        closeError = new Error(
          `POST /api/room (host_close) expected closed === true, got ${JSON.stringify(closeBody.closed)}`,
        );
      }
    } catch (err) {
      closeError = err instanceof Error ? err : new Error(String(err));
    }
  }

  if (checksSucceeded && closeError) {
    throw closeError;
  }

  return { room: { ok: true, closed: true }, roomStream };
}

async function checkRobotsEndpoint(fetchImpl, baseUrl, timeoutMs) {
  const path = "/robots.txt";
  const response = await fetchWithTimeout(
    fetchImpl,
    `${baseUrl}${path}`,
    { method: "GET" },
    timeoutMs,
  );
  if (response.status !== 200) {
    throw new Error(`GET ${path} returned HTTP ${response.status} (expected 200)`);
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("text/plain")) {
    throw new Error(
      `GET ${path} expected text/plain content-type, got ${JSON.stringify(contentType)}`,
    );
  }

  const body = await response.text();
  if (/<!doctype\s+html/i.test(body)) {
    throw new Error(`GET ${path} returned HTML document instead of robots.txt`);
  }
  if (!body.includes("Disallow: /api/")) {
    throw new Error(`GET ${path} missing expected "Disallow: /api/" directive`);
  }
  if (!/^Sitemap:\s*https:\/\/[^\s]+\/sitemap\.xml\b/im.test(body)) {
    throw new Error(`GET ${path} missing canonical "Sitemap: https://.../sitemap.xml" directive`);
  }

  return { status: response.status, contentType };
}

async function checkSitemapEndpoint(fetchImpl, baseUrl, timeoutMs) {
  const path = "/sitemap.xml";
  const response = await fetchWithTimeout(
    fetchImpl,
    `${baseUrl}${path}`,
    { method: "GET" },
    timeoutMs,
  );
  if (response.status !== 200) {
    throw new Error(`GET ${path} returned HTTP ${response.status} (expected 200)`);
  }

  const contentType = response.headers.get("content-type") ?? "";
  const lowerContentType = contentType.toLowerCase();
  if (!lowerContentType.includes("application/xml") && !lowerContentType.includes("text/xml")) {
    throw new Error(
      `GET ${path} expected application/xml content-type, got ${JSON.stringify(contentType)}`,
    );
  }

  const body = await response.text();
  if (/<!doctype\s+html/i.test(body)) {
    throw new Error(`GET ${path} returned HTML document instead of sitemap.xml`);
  }
  if (!body.includes("<urlset")) {
    throw new Error(`GET ${path} missing <urlset> root element`);
  }
  if (!body.includes("/?lang=en")) {
    throw new Error(`GET ${path} missing English "/?lang=en" URL entry`);
  }
  if (!body.includes('hreflang="he-IL"') || !body.includes('hreflang="en"')) {
    throw new Error(`GET ${path} missing hreflang alternates for he-IL and en`);
  }

  return { status: response.status, contentType };
}

async function checkEnglishHtmlEndpoint(fetchImpl, baseUrl, timeoutMs) {
  const path = "/?lang=en";
  const response = await fetchWithTimeout(
    fetchImpl,
    `${baseUrl}${path}`,
    { method: "GET" },
    timeoutMs,
  );
  if (response.status !== 200) {
    throw new Error(`GET ${path} returned HTTP ${response.status} (expected 200)`);
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("text/html")) {
    throw new Error(
      `GET ${path} expected text/html content-type, got ${JSON.stringify(contentType)}`,
    );
  }

  const body = await response.text();
  if (
    !/<html\b[^>]*\blang=["']en["'][^>]*>/i.test(body) ||
    !/<html\b[^>]*\bdir=["']ltr["'][^>]*>/i.test(body)
  ) {
    throw new Error(`GET ${path} expected <html lang="en" dir="ltr">`);
  }
  if (
    !/<link\s+[^>]*rel=["']canonical["'][^>]*href=["']https?:\/\/[^"']+\/\?lang=en["'][^>]*>/i.test(
      body,
    )
  ) {
    throw new Error(`GET ${path} missing self-referencing canonical URL ending in /?lang=en`);
  }
  if (!body.includes("og-image-en.jpg")) {
    throw new Error(`GET ${path} missing English Open Graph image (og-image-en.jpg)`);
  }

  return { status: response.status, contentType };
}

async function checkDailySocialPreviewEndpoint(fetchImpl, baseUrl, timeoutMs) {
  const path = SAMPLE_DAILY_QUERY_PATH;
  const response = await fetchWithTimeout(
    fetchImpl,
    `${baseUrl}${path}`,
    { method: "GET" },
    timeoutMs,
  );
  if (response.status !== 200) {
    throw new Error(`GET ${path} returned HTTP ${response.status} (expected 200)`);
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("text/html")) {
    throw new Error(
      `GET ${path} expected text/html content-type, got ${JSON.stringify(contentType)}`,
    );
  }

  const body = await response.text();
  const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(body);
  const title = titleMatch?.[1] ?? "";
  if (!title.includes("Maya") || !title.includes("420")) {
    throw new Error(
      `GET ${path} expected rewritten <title> referencing Maya and 420, got ${JSON.stringify(title)}`,
    );
  }

  const ogDescMatch =
    /<meta\s+[^>]*property=["']og:description["'][^>]*content=["']([^"']*)["'][^>]*>/i.exec(body);
  const ogDesc = ogDescMatch?.[1] ?? "";
  if (!ogDesc.includes("Maya") || !ogDesc.includes("420")) {
    throw new Error(
      `GET ${path} expected rewritten og:description referencing Maya and 420, got ${JSON.stringify(ogDesc)}`,
    );
  }

  const ogUrlMatch =
    /<meta\s+[^>]*property=["']og:url["'][^>]*content=["']([^"']*)["'][^>]*>/i.exec(body);
  const ogUrl = ogUrlMatch?.[1] ?? "";
  if (
    !ogUrl.includes("daily=2026-12-31") ||
    !ogUrl.includes("target=420") ||
    !ogUrl.includes("by=Maya")
  ) {
    throw new Error(
      `GET ${path} expected rewritten og:url referencing daily=2026-12-31, target=420, and by=Maya, got ${JSON.stringify(ogUrl)}`,
    );
  }

  if (!body.includes("og-image-en.jpg")) {
    throw new Error(`GET ${path} missing English Open Graph image (og-image-en.jpg)`);
  }

  return { status: response.status, contentType };
}

export async function verifyServerEndpoints(
  baseUrl,
  {
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_REMOTE_TIMEOUT_MS,
    seoOnly = false,
    expectedStoreType = null,
  } = {},
) {
  const health = seoOnly
    ? null
    : await checkJsonHealthEndpoint(fetchImpl, baseUrl, "/api/health", timeoutMs);
  const ready = seoOnly
    ? null
    : await checkJsonHealthEndpoint(fetchImpl, baseUrl, "/api/ready", timeoutMs, expectedStoreType);
  const root = await checkRootHeadEndpoint(fetchImpl, baseUrl, timeoutMs);
  const roomCheck = seoOnly ? null : await checkRoomRoundTrip(fetchImpl, baseUrl, timeoutMs);
  const robots = await checkRobotsEndpoint(fetchImpl, baseUrl, timeoutMs);
  const sitemap = await checkSitemapEndpoint(fetchImpl, baseUrl, timeoutMs);
  const englishHtml = await checkEnglishHtmlEndpoint(fetchImpl, baseUrl, timeoutMs);
  const dailyPreview = await checkDailySocialPreviewEndpoint(fetchImpl, baseUrl, timeoutMs);
  return {
    health,
    ready,
    root,
    room: roomCheck ? roomCheck.room : null,
    roomStream: roomCheck ? roomCheck.roomStream : null,
    seo: {
      robots,
      sitemap,
      englishHtml,
      dailyPreview,
    },
  };
}

export async function verifyWithRetries(
  baseUrl,
  {
    retries = DEFAULT_REMOTE_RETRIES,
    retryDelayMs = DEFAULT_REMOTE_RETRY_DELAY_MS,
    timeoutMs = DEFAULT_REMOTE_TIMEOUT_MS,
    seoOnly = false,
    expectedStoreType = null,
    fetchImpl = globalThis.fetch,
    sleep = delay,
    logger = console,
    abortCheck = null,
  } = {},
) {
  let lastError = null;

  for (let attempt = 1; attempt <= retries; attempt += 1) {
    if (abortCheck) {
      abortCheck();
    }

    try {
      const result = await verifyServerEndpoints(baseUrl, {
        fetchImpl,
        timeoutMs,
        seoOnly,
        expectedStoreType,
      });
      return { attempts: attempt, ...result };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (abortCheck) {
        abortCheck();
      }
      if (attempt < retries) {
        logger.log(
          `[smoke-check] Attempt ${attempt}/${retries} failed for ${baseUrl}: ${lastError.message}; retrying in ${retryDelayMs}ms...`,
        );
        await sleep(retryDelayMs);
      }
    }
  }

  throw new Error(
    `Smoke check failed for ${baseUrl} after ${retries} attempt(s): ${lastError?.message ?? "unknown error"}`,
  );
}

async function terminateChildProcess(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  await new Promise((resolveExit) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(forceKillTimer);
      resolveExit();
    };

    child.once("exit", finish);
    child.once("close", finish);

    const forceKillTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // benign-catch: child process may have exited between check and kill
        }
      }
      finish();
    }, SHUTDOWN_GRACE_MS);
    forceKillTimer.unref();

    try {
      child.kill("SIGTERM");
    } catch {
      // benign-catch: child process may already have exited
      finish();
    }
  });
}

export async function runLocalSmokeCheck({
  serverEntry = DEFAULT_SERVER_ENTRY,
  retries = DEFAULT_LOCAL_RETRIES,
  retryDelayMs = DEFAULT_LOCAL_RETRY_DELAY_MS,
  timeoutMs = DEFAULT_LOCAL_TIMEOUT_MS,
  seoOnly = false,
  expectedStoreType = null,
  fetchImpl = globalThis.fetch,
  sleep = delay,
  logger = console,
} = {}) {
  if (!existsSync(serverEntry)) {
    throw new Error(
      `Compiled server entrypoint not found at ${serverEntry}. Run "npm run build" first.`,
    );
  }

  const port = await allocateEphemeralPort("127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;

  let stdoutBuffer = "";
  let stderrBuffer = "";
  let exitInfo = null;
  let spawnError = null;

  const child = spawn(process.execPath, [serverEntry], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout?.on("data", (chunk) => {
    stdoutBuffer = appendCapped(stdoutBuffer, chunk.toString("utf8"));
  });
  child.stderr?.on("data", (chunk) => {
    stderrBuffer = appendCapped(stderrBuffer, chunk.toString("utf8"));
  });
  child.once("error", (err) => {
    spawnError = err;
  });
  child.once("exit", (code, signal) => {
    exitInfo = { code, signal };
  });

  const handleSignal = (signal) => {
    try {
      child.kill("SIGTERM");
    } catch {
      // benign-catch: child process may already have exited during signal forwarding
    }
    process.exitCode = signal === "SIGINT" ? 130 : 143;
  };

  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);

  const formatChildOutput = () => {
    const parts = [];
    if (stderrBuffer.trim()) {
      parts.push(`stderr:\n${stderrBuffer.trim()}`);
    }
    if (stdoutBuffer.trim()) {
      parts.push(`stdout:\n${stdoutBuffer.trim()}`);
    }
    return parts.length > 0 ? `\n${parts.join("\n")}` : "";
  };

  const abortIfChildExited = () => {
    if (spawnError) {
      throw new Error(
        `Failed to spawn server process: ${spawnError.message}${formatChildOutput()}`,
      );
    }
    if (exitInfo !== null) {
      throw new Error(
        `Server process exited prematurely (code=${String(exitInfo.code)}, signal=${String(exitInfo.signal)})${formatChildOutput()}`,
      );
    }
  };

  try {
    logger.log(`[smoke-check] Starting compiled server on ${baseUrl} (${serverEntry})`);
    const result = await verifyWithRetries(baseUrl, {
      retries,
      retryDelayMs,
      timeoutMs,
      seoOnly,
      expectedStoreType,
      fetchImpl,
      sleep,
      logger,
      abortCheck: abortIfChildExited,
    });
    const checkedSummary = seoOnly
      ? `HEAD / -> ${result.root.contentType}, GET /robots.txt, GET /sitemap.xml, GET /?lang=en, GET ${SAMPLE_DAILY_QUERY_PATH}`
      : `GET /api/health, GET /api/ready, HEAD / -> ${result.root.contentType}, POST /api/room, POST /api/room/stream, GET /robots.txt, GET /sitemap.xml, GET /?lang=en, GET ${SAMPLE_DAILY_QUERY_PATH}`;
    logger.log(
      `[smoke-check] Passed local smoke check on ${baseUrl} in ${result.attempts} attempt(s) (${checkedSummary})`,
    );
    return { mode: "local", baseUrl, ...result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${message}${formatChildOutput()}`);
  } finally {
    process.removeListener("SIGINT", handleSignal);
    process.removeListener("SIGTERM", handleSignal);
    await terminateChildProcess(child);
  }
}

export async function runSmokeCheck(options = {}) {
  const {
    url = null,
    serverEntry = DEFAULT_SERVER_ENTRY,
    retries,
    retryDelayMs,
    timeoutMs,
    seoOnly = false,
    expectedStoreType = null,
    fetchImpl = globalThis.fetch,
    sleep = delay,
    logger = console,
  } = options;

  if (url !== null) {
    const baseUrl = normalizeBaseUrl(url);
    const result = await verifyWithRetries(baseUrl, {
      retries: retries ?? DEFAULT_REMOTE_RETRIES,
      retryDelayMs: retryDelayMs ?? DEFAULT_REMOTE_RETRY_DELAY_MS,
      timeoutMs: timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS,
      seoOnly,
      expectedStoreType,
      fetchImpl,
      sleep,
      logger,
    });
    const checkedSummary = seoOnly
      ? `HEAD / -> ${result.root.contentType}, GET /robots.txt, GET /sitemap.xml, GET /?lang=en, GET ${SAMPLE_DAILY_QUERY_PATH}`
      : `GET /api/health, GET /api/ready, HEAD / -> ${result.root.contentType}, POST /api/room, POST /api/room/stream, GET /robots.txt, GET /sitemap.xml, GET /?lang=en, GET ${SAMPLE_DAILY_QUERY_PATH}`;
    logger.log(
      `[smoke-check] Passed remote smoke check on ${baseUrl} in ${result.attempts} attempt(s) (${checkedSummary})`,
    );
    return { mode: "remote", baseUrl, ...result };
  }

  return await runLocalSmokeCheck({
    serverEntry,
    retries: retries ?? DEFAULT_LOCAL_RETRIES,
    retryDelayMs: retryDelayMs ?? DEFAULT_LOCAL_RETRY_DELAY_MS,
    timeoutMs: timeoutMs ?? DEFAULT_LOCAL_TIMEOUT_MS,
    seoOnly,
    expectedStoreType,
    fetchImpl,
    sleep,
    logger,
  });
}

const isMainModule =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    await runSmokeCheck(options);
  } catch (err) {
    console.error(`[smoke-check] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
