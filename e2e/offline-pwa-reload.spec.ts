import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, type Page, test } from "@playwright/test";
import { getCountryDatasetCacheName } from "../src/data/countryDatasetManifest";
import { markHowToPlaySeen } from "./helpers";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DIST_INDEX = resolve(REPO_ROOT, "dist", "index.html");
const DIST_SW = resolve(REPO_ROOT, "dist", "sw.js");
const SERVER_ENTRY = resolve(REPO_ROOT, "dist-server", "server", "index.js");

const SERVER_READY_RETRIES = 40;
const SERVER_READY_DELAY_MS = 250;
const SERVER_SHUTDOWN_GRACE_MS = 3_000;

interface RunningProductionServer {
  readonly baseUrl: string;
  readonly stop: () => Promise<void>;
}

async function allocateEphemeralPort(host = "127.0.0.1"): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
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

async function terminateChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  await new Promise<void>((resolveExit) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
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
    }, SERVER_SHUTDOWN_GRACE_MS);
    forceKillTimer.unref();

    try {
      child.kill("SIGTERM");
    } catch {
      // benign-catch: child process may already have exited
      finish();
    }
  });
}

async function startProductionServer(): Promise<RunningProductionServer> {
  for (const requiredPath of [DIST_INDEX, DIST_SW, SERVER_ENTRY]) {
    if (!existsSync(requiredPath)) {
      throw new Error(
        `Missing production build artifact at ${requiredPath}. Run "npm run build" before running E2E tests.`,
      );
    }
  }

  const port = await allocateEphemeralPort("127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;

  let stdoutBuffer = "";
  let stderrBuffer = "";
  const processState: {
    spawnError: Error | null;
    exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null;
  } = {
    spawnError: null,
    exitInfo: null,
  };

  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuffer = (stdoutBuffer + chunk.toString("utf8")).slice(-4_000);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrBuffer = (stderrBuffer + chunk.toString("utf8")).slice(-4_000);
  });
  child.once("error", (err) => {
    processState.spawnError = err;
  });
  child.once("exit", (code, signal) => {
    processState.exitInfo = { code, signal };
  });

  const formatLogs = (): string => {
    const parts: string[] = [];
    if (stderrBuffer.trim()) parts.push(`stderr:\n${stderrBuffer.trim()}`);
    if (stdoutBuffer.trim()) parts.push(`stdout:\n${stdoutBuffer.trim()}`);
    return parts.length > 0 ? `\n${parts.join("\n")}` : "";
  };

  for (let attempt = 1; attempt <= SERVER_READY_RETRIES; attempt += 1) {
    if (processState.spawnError) {
      await terminateChildProcess(child);
      throw new Error(`Failed to spawn server: ${processState.spawnError.message}${formatLogs()}`);
    }
    if (processState.exitInfo !== null) {
      throw new Error(
        `Server exited prematurely (code=${String(processState.exitInfo.code)}, signal=${String(processState.exitInfo.signal)})${formatLogs()}`,
      );
    }

    try {
      const response = await fetch(`${baseUrl}/api/health`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) {
        const body = (await response.json()) as { ok?: unknown; status?: unknown };
        if (body.ok === true && body.status === "ok") {
          return {
            baseUrl,
            stop: async () => {
              await terminateChildProcess(child);
            },
          };
        }
      }
    } catch {
      // benign-catch: retry until the server finishes binding to the ephemeral port
    }

    await delay(SERVER_READY_DELAY_MS);
  }

  await terminateChildProcess(child);
  throw new Error(`Server at ${baseUrl} did not become healthy in time.${formatLogs()}`);
}

async function waitForActivatedControllingServiceWorker(page: Page): Promise<string> {
  const readyState = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    const active = registration.active;
    if (active && active.state !== "activated") {
      await new Promise<void>((resolveState) => {
        const onStateChange = (): void => {
          if (active.state === "activated" || active.state === "redundant") {
            active.removeEventListener("statechange", onStateChange);
            resolveState();
          }
        };
        active.addEventListener("statechange", onStateChange);
        onStateChange();
      });
    }
    if (!navigator.serviceWorker.controller) {
      await new Promise<void>((resolveCtrl) => {
        const timer = window.setTimeout(resolveCtrl, 5_000);
        const onControllerChange = (): void => {
          window.clearTimeout(timer);
          navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
          resolveCtrl();
        };
        navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
      });
    }
    return {
      activeState: registration.active?.state ?? null,
      activeScriptUrl: registration.active?.scriptURL ?? null,
      controllerScriptUrl: navigator.serviceWorker.controller?.scriptURL ?? null,
    };
  });

  expect(readyState.activeState).toBe("activated");
  expect(readyState.activeScriptUrl).toMatch(/\/sw\.js$/);
  // Workbox is configured with clientsClaim: true, so the first visit becomes
  // controlled immediately on activation without a manual reload.
  expect(readyState.controllerScriptUrl).toMatch(/\/sw\.js$/);
  return readyState.controllerScriptUrl ?? "";
}

async function waitForOfflinePackWarmed(page: Page): Promise<string[]> {
  await expect
    .poll(
      async () =>
        await page.evaluate(async () => {
          const cacheNames = await caches.keys();
          if (cacheNames.some((name) => name.startsWith("namesis-offline-pack-"))) {
            return false;
          }
          const manifestRes = await caches.match("/offline-pack.json");
          if (!manifestRes?.ok) return false;
          const manifest = (await manifestRes.json()) as { urls?: string[] };
          if (!Array.isArray(manifest.urls) || manifest.urls.length === 0) return false;
          const locale = document.documentElement.lang === "en" ? "en" : "he";
          const requiredUrls = manifest.urls.filter((url) => {
            if (locale === "en" && /\/assets\/deferredHe-[^/]+\.js$/i.test(url)) return false;
            if (locale === "he" && /\/assets\/deferredEn-[^/]+\.js$/i.test(url)) return false;
            return true;
          });
          const matches = await Promise.all(requiredUrls.map((url) => caches.match(url)));
          return matches.every((res) => Boolean(res?.ok));
        }),
      { timeout: 30_000, intervals: [250, 500, 1_000] },
    )
    .toBe(true);

  return await page.evaluate(async () => {
    const manifestRes = await caches.match("/offline-pack.json");
    if (!manifestRes?.ok) return [];
    const manifest = (await manifestRes.json()) as { urls?: string[] };
    const locale = document.documentElement.lang === "en" ? "en" : "he";
    return (manifest.urls ?? []).filter((url) => {
      if (locale === "en" && /\/assets\/deferredHe-[^/]+\.js$/i.test(url)) return false;
      if (locale === "he" && /\/assets\/deferredEn-[^/]+\.js$/i.test(url)) return false;
      return true;
    });
  });
}

async function exitGameToHome(page: Page): Promise<void> {
  await page.locator("#btn-exit-room").click();
  await expect(page.locator("#modal-exit-confirm")).toBeVisible();
  await page.locator("#btn-confirm-exit").click();
  await expect(page.locator("#modal-exit-confirm")).toBeHidden();
  await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
}

async function playAndCompleteSoloRound(page: Page, guessName: string): Promise<void> {
  await page.locator("#btn-solo-quick-play").click();
  await expect(page.locator("#btn-start-game")).toBeVisible();
  await page.locator("#btn-mode-none").click();
  await page.locator("#btn-start-game").click();

  const guessInput = page.locator("#inp-guess");
  await expect(guessInput).toBeVisible();
  await guessInput.fill(guessName);
  await page.locator("#btn-submit-guess").click();

  await expect(page.locator("#post-reveal-sections")).toBeVisible({ timeout: 25_000 });
  await expect(page.locator("#btn-next-round")).toBeVisible({ timeout: 25_000 });
  await expect(page.locator("main")).toContainText(guessName);
  await expect(page.locator("#post-reveal-sections")).toContainText(/\d+/);
}

async function playAndCompleteDailyRound(page: Page, guessName: string): Promise<void> {
  await page.locator("#btn-daily-challenge").click();

  const guessInput = page.locator("#inp-guess");
  await expect(guessInput).toBeVisible();
  await expect(page.locator("#input-daily-badge")).toBeVisible();
  await guessInput.fill(guessName);
  await page.locator("#btn-submit-guess").click();

  await expect(page.locator("#post-reveal-sections")).toBeVisible({ timeout: 25_000 });
  await expect(page.locator("#btn-next-round")).toBeVisible({ timeout: 25_000 });
  await expect(page.locator("main")).toContainText(guessName);
  await expect(page.locator("#post-reveal-sections")).toContainText(/\d+/);
}

async function fetchHealthFromPage(page: Page): Promise<{
  ok: boolean;
  status: number;
  contentType: string;
  body: Record<string, unknown>;
}> {
  return await page.evaluate(async () => {
    const response = await fetch("/api/health", { cache: "no-store" });
    const contentType = response.headers.get("content-type") ?? "";
    const body = (await response.json()) as Record<string, unknown>;
    return {
      ok: response.ok,
      status: response.status,
      contentType,
      body,
    };
  });
}

test.describe("Offline PWA reload E2E", () => {
  test.describe.configure({ timeout: 90_000 });

  let server: RunningProductionServer;

  test.beforeAll(async () => {
    server = await startProductionServer();
  });

  test.afterAll(async () => {
    if (server) {
      await server.stop();
    }
  });

  test("activates service worker, warms caches, reloads offline for Solo & Daily, and never intercepts /api/health", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      serviceWorkers: "allow",
    });
    await markHowToPlaySeen(context);
    const page = await context.newPage();

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    let isOffline = false;
    let allowExpectedOfflineHealthConsoleError = false;

    page.on("pageerror", (error) => {
      pageErrors.push(error.message);
    });
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const text = message.text();
      const locationUrl = message.location().url;
      if (text.startsWith("Failed to load resource:")) {
        if (/\/assets\/name-insights-[a-z]+-shard-\d+/i.test(locationUrl)) {
          return;
        }
        if (isOffline && /\/assets\/nameInsights(?:Card)?-[^/]+\.js$/i.test(locationUrl)) {
          return;
        }
        if (isOffline && /^https:\/\/fonts\.(?:googleapis|gstatic)\.com\//i.test(locationUrl)) {
          return;
        }
        if (isOffline && /\/assets\/canvas-confetti-[^/]+\.js$/i.test(locationUrl)) {
          return;
        }
        if (isOffline && /\/api\/telemetry(?:[?#]|$)/.test(locationUrl)) {
          return;
        }
        if (allowExpectedOfflineHealthConsoleError && /\/api\/health(?:[?#]|$)/.test(locationUrl)) {
          return;
        }
      }
      consoleErrors.push(locationUrl ? `${text} (${locationUrl})` : text);
    });

    try {
      // 1. Load production app on http://127.0.0.1:<ephemeral-port> and verify online /api/health
      await page.goto(`${server.baseUrl}/`, { waitUntil: "load" });
      await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
      await expect(page.locator("#btn-daily-challenge")).toBeVisible();

      const onlineHealth = await fetchHealthFromPage(page);
      expect(onlineHealth.status).toBe(200);
      expect(onlineHealth.ok).toBe(true);
      expect(onlineHealth.contentType.toLowerCase()).toContain("application/json");
      expect(onlineHealth.body["ok"]).toBe(true);
      expect(onlineHealth.body["status"]).toBe("ok");

      // 2. Wait explicitly for deferred SW registration, activation, and immediate first-visit control (clientsClaim: true)
      await waitForActivatedControllingServiceWorker(page);
      await expect(page.locator("#header-offline-pill")).toBeHidden();
      await expect(page.locator("#header-offline-pill")).toHaveAttribute("data-offline", "false");

      // 3. Wait for idle background warming of the Solo + Daily offline pack WITHOUT prior online play
      const warmedPackUrls = await waitForOfflinePackWarmed(page);
      expect(
        warmedPackUrls.some((pathname) => /\/assets\/names-db-(?!us-)[^/]+\.js$/i.test(pathname)),
      ).toBe(true);
      expect(
        warmedPackUrls.some((pathname) => /\/assets\/sessionController-[^/]+\.js$/i.test(pathname)),
      ).toBe(true);

      // 4. Inspect real CacheStorage before going offline
      const cacheSnapshot = await page.evaluate(async () => {
        const names = await caches.keys();
        const entriesByCache: Record<string, string[]> = {};
        for (const name of names) {
          const cache = await caches.open(name);
          const requests = await cache.keys();
          entriesByCache[name] = requests.map((req) => new URL(req.url).pathname);
        }
        return entriesByCache;
      });

      const cacheNames = Object.keys(cacheSnapshot);
      expect(cacheNames.some((name) => name.startsWith("namesis-offline-pack-"))).toBe(false);

      // Verify zero duplicate warmed URLs across Workbox caches
      const seenByCache = new Map<string, string[]>();
      for (const [cacheName, paths] of Object.entries(cacheSnapshot)) {
        for (const pathname of paths) {
          const owners = seenByCache.get(pathname) ?? [];
          owners.push(cacheName);
          seenByCache.set(pathname, owners);
        }
      }
      for (const warmedUrl of warmedPackUrls) {
        expect(
          seenByCache.get(warmedUrl),
          `Expected warmed URL ${warmedUrl} to exist in exactly one Workbox cache`,
        ).toHaveLength(1);
      }

      const precacheName = cacheNames.find((name) => name.startsWith("workbox-precache-"));
      expect(precacheName).toBeDefined();
      const precacheUrls = precacheName ? (cacheSnapshot[precacheName] ?? []) : [];
      expect(precacheUrls.some((pathname) => pathname.endsWith("/index.html"))).toBe(true);
      expect(precacheUrls.some((pathname) => /\/assets\/index-[^/]+\.js$/i.test(pathname))).toBe(
        true,
      );

      const ilNamesCacheUrls = cacheSnapshot[getCountryDatasetCacheName("IL")] ?? [];
      expect(
        ilNamesCacheUrls.some((pathname) => /\/assets\/names-db-(?!us-)[^/]+\.js$/i.test(pathname)),
      ).toBe(true);

      const lazyAssetsUrls = cacheSnapshot["namesis-lazy-assets-v1"] ?? [];
      expect(lazyAssetsUrls.length).toBeGreaterThan(0);
      expect(lazyAssetsUrls.some((pathname) => /\/assets\/[^/]+\.js$/i.test(pathname))).toBe(true);

      // 5. Switch browser context offline and execute a full page reload
      isOffline = true;
      await context.setOffline(true);
      await page.reload({ waitUntil: "load" });

      // 6. Verify clean offline boot, controlling SW, and ready offline status UI
      await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
      await expect(page.locator("#btn-daily-challenge")).toBeVisible();

      const offlineController = await page.evaluate(
        () => navigator.serviceWorker.controller?.scriptURL ?? null,
      );
      expect(offlineController).toMatch(/\/sw\.js$/);

      await expect(page.locator("#header-offline-pill")).toBeVisible();
      await expect(page.locator("#header-offline-pill")).toHaveAttribute("data-offline", "true");
      await expect(page.locator("#home-join-offline-notice")).toBeVisible();
      await expect(page.locator("#home-party-offline-notice")).toBeVisible();
      await expect(page.locator("#home-party-offline-notice")).toHaveAttribute(
        "data-offline-pack-ready",
        "true",
      );

      // 7. Play and score a Solo round completely offline (zero prior online play)
      await playAndCompleteSoloRound(page, "דניאל");
      await exitGameToHome(page);

      // 8. Play and score a Daily round completely offline (zero prior online play)
      await playAndCompleteDailyRound(page, "נועה");
      await exitGameToHome(page);

      // 8b. Verify PWA shortcut launches /?mode=solo and /?mode=daily work completely offline
      await page.goto(`${server.baseUrl}/?mode=solo`, { waitUntil: "load" });
      await expect(page.locator("#btn-start-game")).toBeVisible({ timeout: 25_000 });
      await page.locator("#btn-exit-room").click();
      await expect(page.locator("#btn-solo-quick-play")).toBeVisible();

      await page.goto(`${server.baseUrl}/?mode=daily`, { waitUntil: "load" });
      await expect(page.locator("#inp-guess")).toBeVisible({ timeout: 25_000 });
      await expect(page.locator("#input-daily-badge")).toBeVisible();
      await exitGameToHome(page);

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);

      // 9. Verify /api/health fails as a network error offline (never intercepted by navigateFallback)
      allowExpectedOfflineHealthConsoleError = true;
      const offlineHealthResult = await page.evaluate(async () => {
        try {
          const response = await fetch("/api/health", { cache: "no-store" });
          const text = await response.text();
          return {
            rejected: false,
            status: response.status,
            contentType: response.headers.get("content-type") ?? "",
            bodyPrefix: text.slice(0, 120),
          };
        } catch (err) {
          return {
            rejected: true,
            errorName: err instanceof Error ? err.name : typeof err,
            errorMessage: err instanceof Error ? err.message : String(err),
          };
        }
      });
      expect(offlineHealthResult.rejected).toBe(true);

      // Also confirm direct navigation to /api/health while offline fails instead of returning index.html
      const healthNavPage = await context.newPage();
      try {
        let navigationFailed = false;
        try {
          await healthNavPage.goto(`${server.baseUrl}/api/health`, {
            waitUntil: "domcontentloaded",
          });
        } catch {
          // benign-catch: navigation to /api/health offline is expected to fail with a network error
          navigationFailed = true;
        }
        expect(navigationFailed).toBe(true);
      } finally {
        await healthNavPage.close();
      }
      allowExpectedOfflineHealthConsoleError = false;

      // 10. Return online and verify offline UI clears and /api/health recovers
      isOffline = false;
      await context.setOffline(false);
      await expect(page.locator("#header-offline-pill")).toBeHidden();
      await expect(page.locator("#header-offline-pill")).toHaveAttribute("data-offline", "false");
      await expect(page.locator("#home-join-offline-notice")).toBeHidden();
      await expect(page.locator("#home-party-offline-notice")).toBeHidden();

      const recoveredHealth = await fetchHealthFromPage(page);
      expect(recoveredHealth.status).toBe(200);
      expect(recoveredHealth.ok).toBe(true);
      expect(recoveredHealth.contentType.toLowerCase()).toContain("application/json");
      expect(recoveredHealth.body["ok"]).toBe(true);
      expect(recoveredHealth.body["status"]).toBe("ok");

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("suppresses automatic offline pack warming when saveData is true and shows incomplete banner copy in Hebrew and English", async ({
    browser,
  }) => {
    for (const { lang, locale, expectedFragment } of [
      {
        lang: "he",
        locale: "he-IL",
        expectedFragment: "ביקור קצר אונליין כדי להשלים הורדה",
      },
      {
        lang: "en",
        locale: "en-US",
        expectedFragment: "need a brief online visit to finish downloading",
      },
    ]) {
      const context = await browser.newContext({
        serviceWorkers: "allow",
        locale,
      });
      await markHowToPlaySeen(context);
      await context.addInitScript(() => {
        Object.defineProperty(navigator, "connection", {
          configurable: true,
          value: { saveData: true },
        });
      });
      const page = await context.newPage();
      const offlinePackRequests: string[] = [];
      page.on("request", (req) => {
        if (new URL(req.url()).pathname === "/offline-pack.json") {
          offlinePackRequests.push(req.url());
        }
      });

      try {
        await page.goto(`${server.baseUrl}/?lang=${lang}`, { waitUntil: "load" });
        await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
        await waitForActivatedControllingServiceWorker(page);
        // Wait past the idle callback window to ensure Save-Data prevents warming
        await delay(3_500);

        expect(offlinePackRequests).toEqual([]);
        const hasOfflinePackCache = await page.evaluate(async () => {
          const keys = await caches.keys();
          return keys.includes("namesis-offline-pack-v1");
        });
        expect(hasOfflinePackCache).toBe(false);

        await context.setOffline(true);
        const notice = page.locator("#home-party-offline-notice");
        await expect(notice).toBeVisible();
        await expect(notice).toHaveAttribute("data-offline-pack-ready", "false");
        await expect(notice).toContainText(expectedFragment);
      } finally {
        await context.close();
      }
    }
  });

  test("launches English PWA (/?lang=en) offline in LTR English after a single online visit", async ({
    browser,
  }) => {
    const context = await browser.newContext({
      serviceWorkers: "allow",
      locale: "en-US",
    });
    await markHowToPlaySeen(context);
    const page = await context.newPage();

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    let isOffline = false;

    page.on("pageerror", (error) => {
      pageErrors.push(error.message);
    });
    page.on("console", (message) => {
      if (message.type() !== "error") return;
      const text = message.text();
      const locationUrl = message.location().url;
      if (text.startsWith("Failed to load resource:")) {
        if (isOffline && /^https:\/\/fonts\.(?:googleapis|gstatic)\.com\//i.test(locationUrl)) {
          return;
        }
        if (isOffline && /\/api\/telemetry(?:[?#]|$)/.test(locationUrl)) {
          return;
        }
      }
      consoleErrors.push(locationUrl ? `${text} (${locationUrl})` : text);
    });

    try {
      // 1. Visit /?lang=en online and wait for sw.js activation without a controlled reload
      await page.goto(`${server.baseUrl}/?lang=en`, { waitUntil: "load" });
      await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
      await waitForActivatedControllingServiceWorker(page);

      // 2. Confirm assets/en-*.js is present in Workbox precache immediately on activation
      const precacheUrls = await page.evaluate(async () => {
        const names = await caches.keys();
        const precacheName = names.find((name) => name.startsWith("workbox-precache-"));
        if (!precacheName) return [];
        const cache = await caches.open(precacheName);
        const requests = await cache.keys();
        return requests.map((req) => new URL(req.url).pathname);
      });
      expect(precacheUrls.some((pathname) => /\/assets\/en-[^/]+\.js$/i.test(pathname))).toBe(true);

      // 3. Go offline and navigate to /?lang=en (English PWA start_url)
      isOffline = true;
      await context.setOffline(true);
      await page.goto(`${server.baseUrl}/?lang=en`, { waitUntil: "load" });
      await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
      await expect(page.locator("#btn-daily-challenge")).toBeVisible();

      // 4. Verify LTR English locale, English home copy, and zero console/page errors
      const docLocale = await page.evaluate(() => ({
        lang: document.documentElement.lang,
        dir: document.documentElement.dir,
      }));
      expect(docLocale).toEqual({ lang: "en", dir: "ltr" });
      await expect(page.locator("#btn-solo-quick-play")).toContainText("Play Solo vs. Bots");
      await expect(page.locator("#btn-daily-challenge")).toContainText("Play Daily Challenge");
      await expect(page.locator("#header-offline-pill")).toBeVisible();
      await expect(page.locator("#header-offline-pill")).toHaveAttribute("data-offline", "true");

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
