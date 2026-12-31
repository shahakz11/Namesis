import "@/styles/main.css";
import {
  applyDocumentLocale,
  getLocaleDir,
  isEnglishCatalogLoaded,
  resolveInitialLocale,
  setLocale,
  type UiLocale,
} from "@/i18n";
import {
  classifyErrorKind,
  initDiagnosticTelemetryDeferred,
  loadDiagnosticsModule,
  loadErrorReporterModule,
  reportClientError,
  reportDiagnostic,
} from "@/telemetry/bootBridge";
import type { DiagnosticTelemetryOptions } from "@/telemetry/diagnostics";
import type { TelemetryErrorKind } from "@/telemetry/errorReporter";
import { getTelemetrySessionId } from "@/telemetry/rumState";
import { mountNamesisApp } from "@/ui/app";
import { createDeferredPwaInstallController } from "@/ui/deferredPwaInstall";
import { createDeferredSwUpdateCoordinator } from "@/ui/deferredSwUpdate";
import type { SwUpdateCoordinator } from "@/ui/swUpdate";

export interface NamesisBootController {
  mounted: boolean;
  timerId: number | null;
  markMounted: () => void;
  showFailure: () => void;
}

declare global {
  interface Window {
    __NAMESIS_BOOT__?: NamesisBootController;
    __NAMESIS_LOCALE__?: UiLocale;
  }
}

export type BootstrapMountCleanup = (() => void) & {
  hasActiveUnpersistedSession?: () => boolean;
  hasActiveRoomSession?: () => boolean;
  notifyOfflinePreloadError?: () => void;
};

export interface BootstrapOptions {
  mount?: (root: HTMLElement) => BootstrapMountCleanup;
  reload?: () => void;
  hasActiveUnpersistedSession?: () => boolean;
  registerServiceWorker?: () => Promise<ServiceWorkerRegistration | null>;
  deferServiceWorkerRegistration?: boolean;
  swUpdate?: SwUpdateCoordinator;
  diagnosticTelemetry?: DiagnosticTelemetryOptions;
}

export interface RegisterServiceWorkerOptions {
  readonly allowInTest?: boolean;
  readonly swUrl?: string;
}

export interface DeferredServiceWorkerScheduleOptions {
  readonly immediate?: boolean;
  readonly idleTimeoutMs?: number;
  readonly fallbackDelayMs?: number;
}

const isVitest = typeof globalThis === "object" && "__vitest_worker__" in globalThis;

export function canRegisterServiceWorker(options?: RegisterServiceWorkerOptions): boolean {
  if (!options?.allowInTest && isVitest) {
    return false;
  }
  if (!options?.allowInTest && !import.meta.env.PROD) {
    return false;
  }
  return (
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    typeof navigator.serviceWorker?.register === "function"
  );
}

export async function registerAppServiceWorker(
  options?: RegisterServiceWorkerOptions,
): Promise<ServiceWorkerRegistration | null> {
  if (!canRegisterServiceWorker(options)) {
    return null;
  }
  try {
    return await navigator.serviceWorker.register(options?.swUrl ?? "/sw.js", {
      scope: "/",
      updateViaCache: "none",
    });
  } catch (err) {
    reportDiagnostic("app.sw_register", err, {
      failureStage: "sw_register",
      errorKind: classifyErrorKind(err),
    });
    return null;
  }
}

export function scheduleDeferredServiceWorkerRegistration(
  callback: () => void,
  options?: DeferredServiceWorkerScheduleOptions,
): () => void {
  if (options?.immediate) {
    callback();
    return () => {};
  }
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }

  const idleTimeoutMs = options?.idleTimeoutMs ?? 2_000;
  const fallbackDelayMs = options?.fallbackDelayMs ?? 200;
  const win = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };

  let cancelled = false;
  let fired = false;
  let listeningForLoad = false;
  let idleHandle: number | null = null;
  let timerHandle: number | null = null;

  const clearIdleHandles = (): void => {
    if (idleHandle !== null) {
      if (typeof win.cancelIdleCallback === "function") {
        win.cancelIdleCallback(idleHandle);
      }
      idleHandle = null;
    }
    if (timerHandle !== null) {
      window.clearTimeout(timerHandle);
      timerHandle = null;
    }
  };

  const runOnce = (): void => {
    if (cancelled || fired) return;
    fired = true;
    clearIdleHandles();
    callback();
  };

  const scheduleIdle = (): void => {
    if (cancelled || fired) return;
    if (typeof win.requestIdleCallback === "function") {
      idleHandle = win.requestIdleCallback(
        () => {
          idleHandle = null;
          runOnce();
        },
        { timeout: idleTimeoutMs },
      );
      return;
    }
    timerHandle = window.setTimeout(() => {
      timerHandle = null;
      runOnce();
    }, fallbackDelayMs);
  };

  const onWindowLoad = (): void => {
    listeningForLoad = false;
    scheduleIdle();
  };

  if (document.readyState === "complete") {
    scheduleIdle();
  } else {
    listeningForLoad = true;
    window.addEventListener("load", onWindowLoad, { once: true });
  }

  return () => {
    cancelled = true;
    if (listeningForLoad) {
      window.removeEventListener("load", onWindowLoad);
      listeningForLoad = false;
    }
    clearIdleHandles();
  };
}

export const PRELOAD_RELOAD_STORAGE_KEY = "namesis_vite_preload_reload_at";
export const PRELOAD_RELOAD_COOLDOWN_MS = 15_000;

const SVG_NS = "http://www.w3.org/2000/svg";

const BENIGN_ERROR_PATTERNS: readonly RegExp[] = [
  /ResizeObserver loop/i,
  /^Script error\.?$/i,
  /AbortError/i,
  /The user aborted a request/i,
];

const EXTENSION_URL_PATTERN = /^(?:chrome|moz|safari|ms-browser)-extension:\/\//i;

const BACKGROUND_TELEMETRY_CHUNK_PATTERN =
  /(?:\/assets\/|\/src\/telemetry\/|["'(\s]|^)(?:web-vitals|rum|diagnostics|errorReporter)(?:-[A-Za-z0-9_-]+)?(?:\.(?:m?js|ts|css))?(?:[:?#"'()\s]|$)/i;

export function isBackgroundTelemetryPreloadError(payload: unknown): boolean {
  if (typeof payload === "string") {
    return BACKGROUND_TELEMETRY_CHUNK_PATTERN.test(payload);
  }
  if (typeof payload !== "object" || payload === null) {
    return false;
  }
  const record = payload as Record<string, unknown>;
  for (const key of ["message", "stack", "filename", "url", "href"] as const) {
    const value = record[key];
    if (typeof value === "string" && BACKGROUND_TELEMETRY_CHUNK_PATTERN.test(value)) {
      return true;
    }
  }
  return false;
}

function createSvgIcon(paths: readonly string[], size: number, strokeWidth: number): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", String(strokeWidth));
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");

  for (const raw of paths) {
    if (raw.startsWith("M")) {
      const path = document.createElementNS(SVG_NS, "path");
      path.setAttribute("d", raw);
      svg.appendChild(path);
    } else if (raw.startsWith("L:")) {
      const [x1 = "0", y1 = "0", x2 = "0", y2 = "0"] = raw.slice(2).split(",");
      const line = document.createElementNS(SVG_NS, "line");
      line.setAttribute("x1", x1);
      line.setAttribute("y1", y1);
      line.setAttribute("x2", x2);
      line.setAttribute("y2", y2);
      svg.appendChild(line);
    } else if (raw.startsWith("P:")) {
      const polyline = document.createElementNS(SVG_NS, "polyline");
      polyline.setAttribute("points", raw.slice(2));
      svg.appendChild(polyline);
    }
  }
  return svg;
}

function createWarningIcon(size = 24): SVGSVGElement {
  return createSvgIcon(
    [
      "M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z",
      "L:12,9,12,13",
      "L:12,17,12.01,17",
    ],
    size,
    2,
  );
}

function createRefreshIcon(size = 20): SVGSVGElement {
  return createSvgIcon(["P:23 4 23 10 17 10", "M20.49 15a9 9 0 1 1-2.12-9.36L23 10"], size, 2.2);
}

function defaultReload(): void {
  window.location.reload();
}

function readPreloadReloadTimestamp(): number | null {
  try {
    const raw = window.sessionStorage.getItem(PRELOAD_RELOAD_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    // benign-catch: sessionStorage unavailable in restricted/private-browsing environments
    return null;
  }
}

function writePreloadReloadTimestamp(timestamp: number): boolean {
  try {
    window.sessionStorage.setItem(PRELOAD_RELOAD_STORAGE_KEY, String(timestamp));
    return true;
  } catch {
    // benign-catch: sessionStorage unavailable in restricted/private-browsing environments
    return false;
  }
}

function clearPreloadReloadTimestamp(): void {
  try {
    window.sessionStorage.removeItem(PRELOAD_RELOAD_STORAGE_KEY);
  } catch {
    // benign-catch: ignore restricted sessionStorage environments
  }
}

function markBootWatchdogDone(): void {
  window.__NAMESIS_BOOT__?.markMounted();
}

export function isBenignRuntimeError(info: {
  message?: string;
  filename?: string;
  error?: unknown;
}): boolean {
  const filename = info.filename?.trim() ?? "";
  if (filename && EXTENSION_URL_PATTERN.test(filename)) {
    return true;
  }

  const errObj = info.error;
  const errName =
    typeof errObj === "object" && errObj !== null && "name" in errObj
      ? String((errObj as { name?: unknown }).name ?? "")
      : "";
  const errMsg =
    typeof errObj === "object" && errObj !== null && "message" in errObj
      ? String((errObj as { message?: unknown }).message ?? "")
      : typeof errObj === "string"
        ? errObj
        : "";
  const message = (info.message || errMsg || errName).trim();

  if (!message && errObj == null) {
    return true;
  }

  if (errName === "AbortError") {
    return true;
  }

  return BENIGN_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

const UI_LANG_STORAGE_KEY = "namesis_ui_lang_v1";

const RECOVERY_COPY = {
  he: {
    head: "המשחק לא נטען",
    desc: "נראה שיש בעיית חיבור או תקלה זמנית בטעינת העמוד. נסו לרענן כדי לחזור למשחק.",
    reload: "רענן עמוד",
    runtime: "אירעה תקלה זמנית במשחק. אם המסך לא מגיב, נסו לרענן את העמוד.",
    dismiss: "סגור",
    dismissAria: "סגור הודעת תקלה",
  },
  en: {
    head: "Game failed to load",
    desc: "There seems to be a connection issue or temporary error loading the page. Try reloading to get back into the game.",
    reload: "Reload page",
    runtime:
      "A temporary error occurred in the game. If the screen is unresponsive, try reloading the page.",
    dismiss: "Dismiss",
    dismissAria: "Dismiss error message",
  },
} as const;

function parseLocaleTag(raw: string | null | undefined): UiLocale | null {
  const code = (raw ?? "").trim().toLowerCase();
  if (!code) return null;
  if (code === "en" || code.startsWith("en-")) return "en";
  if (code === "he" || code.startsWith("he-") || code.startsWith("iw")) return "he";
  return null;
}

export function resolveRecoveryLocale(): UiLocale {
  try {
    const saved = window.localStorage?.getItem(UI_LANG_STORAGE_KEY);
    if (saved === "en" || saved === "he") {
      return saved;
    }
  } catch {
    // benign-catch: ignore restricted localStorage environments (SecurityError)
  }

  const docLocale = parseLocaleTag(document.documentElement?.lang);
  if (docLocale) {
    return docLocale;
  }

  if (window.__NAMESIS_LOCALE__ === "en" || window.__NAMESIS_LOCALE__ === "he") {
    return window.__NAMESIS_LOCALE__;
  }

  return resolveInitialLocale();
}

export function renderStartupRecoveryCard(
  container: HTMLElement | null,
  reload: () => void = defaultReload,
): HTMLElement {
  const target = container ?? document.body;
  const locale = resolveRecoveryLocale();
  const copy = RECOVERY_COPY[locale];

  const shell = document.createElement("div");
  shell.id = "namesis-startup-recovery";
  shell.className = "namesis-boot-shell";
  shell.setAttribute("role", "alert");
  shell.setAttribute("aria-live", "assertive");
  shell.setAttribute("dir", getLocaleDir(locale));
  shell.setAttribute("lang", locale);

  const main = document.createElement("main");
  main.className = "namesis-boot-main";

  const header = document.createElement("header");
  header.className = "namesis-boot-header";
  const wordmark = document.createElement("h1");
  wordmark.className = "namesis-boot-wordmark";
  wordmark.setAttribute("dir", "ltr");
  wordmark.textContent = "Namesis";
  header.appendChild(wordmark);

  const card = document.createElement("section");
  card.className = "namesis-boot-card";
  card.setAttribute("aria-labelledby", "namesis-recovery-heading");

  const iconBox = document.createElement("div");
  iconBox.className = "namesis-boot-icon";
  iconBox.setAttribute("aria-hidden", "true");
  iconBox.appendChild(createWarningIcon(24));

  const heading = document.createElement("h2");
  heading.id = "namesis-recovery-heading";
  heading.className = "namesis-boot-title";
  heading.textContent = copy.head;

  const description = document.createElement("p");
  description.className = "namesis-boot-text";
  description.textContent = copy.desc;

  const reloadBtn = document.createElement("button");
  reloadBtn.id = "namesis-recovery-reload-btn";
  reloadBtn.type = "button";
  reloadBtn.className = "namesis-boot-btn";
  reloadBtn.appendChild(createRefreshIcon(20));
  const btnLabel = document.createElement("span");
  btnLabel.textContent = copy.reload;
  reloadBtn.appendChild(btnLabel);
  reloadBtn.addEventListener("click", () => {
    reload();
  });

  card.append(iconBox, heading, description, reloadBtn);
  main.append(header, card);
  shell.appendChild(main);

  target.replaceChildren(shell);
  return shell;
}

function promoteRuntimeBannerPopover(banner: HTMLElement): void {
  if (typeof banner.showPopover !== "function") return;
  if (typeof banner.hidePopover === "function") {
    let isOpen = banner.dataset.popoverOpen === "true";
    if (!isOpen) {
      try {
        isOpen = banner.matches(":popover-open");
      } catch {
        // benign-catch: :popover-open selector unsupported in older browsers/jsdom
        isOpen = false;
      }
    }
    if (isOpen) {
      try {
        banner.hidePopover();
      } catch {
        // benign-catch: ignore if popover is already closed
      }
      delete banner.dataset.popoverOpen;
    }
  }
  try {
    banner.showPopover();
    banner.dataset.popoverOpen = "true";
  } catch {
    // benign-catch: showPopover may fail when unsupported or banner is detached
    delete banner.dataset.popoverOpen;
  }
}

function safeHideRuntimeBannerPopover(banner: HTMLElement): void {
  if (typeof banner.hidePopover === "function") {
    try {
      banner.hidePopover();
    } catch {
      // benign-catch: ignore if popover is already closed
    }
  }
  delete banner.dataset.popoverOpen;
}

function getRuntimeBannerHost(): HTMLElement {
  const openDialogs = document.querySelectorAll<HTMLDialogElement>("dialog[open]");
  const topDialog = openDialogs[openDialogs.length - 1];
  return topDialog ?? document.body;
}

export function showRuntimeRecoveryBanner(reload: () => void = defaultReload): HTMLElement {
  const host = getRuntimeBannerHost();
  const locale = resolveRecoveryLocale();
  const copy = RECOVERY_COPY[locale];
  const dir = getLocaleDir(locale);
  const existing = document.getElementById("namesis-runtime-error-banner");
  if (existing) {
    existing.setAttribute("dir", dir);
    existing.setAttribute("lang", locale);
    const existingText = existing.querySelector(".namesis-error-banner-text");
    if (existingText) existingText.textContent = copy.runtime;
    const existingReload = existing.querySelector("#namesis-banner-reload-btn");
    if (existingReload) existingReload.textContent = copy.reload;
    const existingDismiss = existing.querySelector("#namesis-banner-dismiss-btn");
    if (existingDismiss) {
      existingDismiss.setAttribute("aria-label", copy.dismissAria);
      existingDismiss.textContent = copy.dismiss;
    }
    if (existing.parentElement !== host) {
      safeHideRuntimeBannerPopover(existing);
      host.appendChild(existing);
    }
    promoteRuntimeBannerPopover(existing);
    return existing;
  }

  const banner = document.createElement("div");
  banner.id = "namesis-runtime-error-banner";
  banner.className = "namesis-error-banner";
  banner.setAttribute("popover", "manual");
  banner.setAttribute("role", "alert");
  banner.setAttribute("aria-live", "assertive");
  banner.setAttribute("dir", dir);
  banner.setAttribute("lang", locale);

  const card = document.createElement("div");
  card.className = "namesis-error-banner-card";

  const content = document.createElement("div");
  content.className = "namesis-error-banner-content";

  const iconWrap = document.createElement("span");
  iconWrap.setAttribute("aria-hidden", "true");
  iconWrap.style.color = "#fbbf24";
  iconWrap.style.display = "inline-flex";
  iconWrap.style.flexShrink = "0";
  iconWrap.appendChild(createWarningIcon(20));

  const text = document.createElement("p");
  text.className = "namesis-error-banner-text";
  text.textContent = copy.runtime;

  content.append(iconWrap, text);

  const actions = document.createElement("div");
  actions.className = "namesis-error-banner-actions";

  const reloadBtn = document.createElement("button");
  reloadBtn.id = "namesis-banner-reload-btn";
  reloadBtn.type = "button";
  reloadBtn.className = "namesis-error-banner-reload";
  reloadBtn.textContent = copy.reload;
  reloadBtn.addEventListener("click", () => {
    reload();
  });

  const dismissBtn = document.createElement("button");
  dismissBtn.id = "namesis-banner-dismiss-btn";
  dismissBtn.type = "button";
  dismissBtn.className = "namesis-error-banner-dismiss";
  dismissBtn.setAttribute("aria-label", copy.dismissAria);
  dismissBtn.textContent = copy.dismiss;
  dismissBtn.addEventListener("click", () => {
    safeHideRuntimeBannerPopover(banner);
    banner.remove();
  });

  actions.append(reloadBtn, dismissBtn);
  card.append(content, actions);
  banner.appendChild(card);
  host.appendChild(banner);
  promoteRuntimeBannerPopover(banner);
  return banner;
}

export function initAppBootstrap(options: BootstrapOptions = {}): () => void {
  const reload = options.reload ?? defaultReload;
  const pwaInstall = createDeferredPwaInstallController();

  const ownsSwUpdate = !options.swUpdate;
  let deferredSwUpdate: ReturnType<typeof createDeferredSwUpdateCoordinator> | null = null;
  let swUpdate: SwUpdateCoordinator;
  if (options.swUpdate) {
    swUpdate = options.swUpdate;
  } else {
    deferredSwUpdate = createDeferredSwUpdateCoordinator({ reload });
    swUpdate = deferredSwUpdate;
  }
  const mount =
    options.mount ??
    ((rootEl: HTMLElement) =>
      mountNamesisApp(rootEl, { reloadPage: reload, pwaInstall, swUpdate }));
  const registerSw = options.registerServiceWorker ?? (() => registerAppServiceWorker());

  let isMounted = false;
  let isDisposed = false;
  let unmountApp: BootstrapMountCleanup | null = null;
  let disposeRum: (() => void) | null = null;
  let disposeDiagnosticSink: (() => void) | null = initDiagnosticTelemetryDeferred(
    options.diagnosticTelemetry,
  );
  let cancelPostPaintHydration: (() => void) | null = null;
  let cancelSwRegistration: (() => void) | null = null;
  let preloadGuardClearTimer: number | null = null;
  let swRegistration: ServiceWorkerRegistration | null = null;

  const schedulePostPaint = (cb: () => void): (() => void) => {
    if (isVitest) {
      cb();
      return () => {};
    }
    let fired = false;
    let rafId: number | null = null;
    let timerId: number | null = null;
    const cancel = (): void => {
      if (rafId !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };
    const run = (): void => {
      if (fired || isDisposed) return;
      fired = true;
      cancel();
      cb();
    };
    if (typeof window.requestAnimationFrame === "function") {
      rafId = window.requestAnimationFrame(run);
    }
    timerId = window.setTimeout(run, 50);
    return cancel;
  };

  const clearGuardTimer = (): void => {
    if (preloadGuardClearTimer !== null) {
      window.clearTimeout(preloadGuardClearTimer);
      preloadGuardClearTimer = null;
    }
  };

  const schedulePreloadGuardCleanup = (): void => {
    const lastReloadAt = readPreloadReloadTimestamp();
    if (lastReloadAt === null) {
      clearPreloadReloadTimestamp();
      return;
    }
    const elapsed = Date.now() - lastReloadAt;
    if (elapsed < 0 || elapsed >= PRELOAD_RELOAD_COOLDOWN_MS) {
      clearPreloadReloadTimestamp();
      return;
    }
    clearGuardTimer();
    preloadGuardClearTimer = window.setTimeout(() => {
      preloadGuardClearTimer = null;
      clearPreloadReloadTimestamp();
    }, PRELOAD_RELOAD_COOLDOWN_MS - elapsed);
  };

  const handleFailure = (
    info: { message?: string; filename?: string; error?: unknown },
    kind: Extract<TelemetryErrorKind, "error" | "unhandledrejection">,
  ): void => {
    const benign = isBenignRuntimeError(info);
    if (!isMounted) {
      if (!benign) {
        reportClientError({
          kind,
          error: info.error,
          message: info.message,
          filename: info.filename,
          phase: "boot",
        });
      }
      void loadDiagnosticsModule();
      markBootWatchdogDone();
      const root = document.getElementById("app");
      renderStartupRecoveryCard(root, reload);
      return;
    }

    if (benign) {
      return;
    }

    reportClientError({
      kind,
      error: info.error,
      message: info.message,
      filename: info.filename,
    });
    showRuntimeRecoveryBanner(reload);
  };

  const onWindowError = (event: ErrorEvent): void => {
    handleFailure(
      {
        message: event.message,
        filename: event.filename,
        error: event.error,
      },
      "error",
    );
  };

  const onUnhandledRejection = (event: PromiseRejectionEvent): void => {
    handleFailure(
      {
        error: event.reason,
      },
      "unhandledrejection",
    );
  };

  const isInActiveRoomSession = (): boolean =>
    Boolean(
      unmountApp?.hasActiveRoomSession?.() ||
        (options.hasActiveUnpersistedSession
          ? options.hasActiveUnpersistedSession()
          : unmountApp?.hasActiveUnpersistedSession?.()),
    );

  const onVitePreloadError = (event: Event): void => {
    const preloadPayload = (event as Event & { payload?: unknown }).payload;
    const isOffline = typeof navigator !== "undefined" && navigator.onLine === false;
    if (isOffline && isBackgroundTelemetryPreloadError(preloadPayload)) {
      event.preventDefault();
      return;
    }

    reportClientError({
      kind: "preload_error",
      error: preloadPayload,
      message:
        preloadPayload instanceof Error
          ? preloadPayload.message
          : typeof preloadPayload === "string"
            ? preloadPayload
            : "Vite chunk preload error",
      ...(!isMounted ? { phase: "boot" as const } : {}),
    });

    event.preventDefault();
    if (isOffline) {
      unmountApp?.notifyOfflinePreloadError?.();
      return;
    }
    const now = Date.now();
    const lastReloadAt = readPreloadReloadTimestamp();
    if (
      isInActiveRoomSession() ||
      (lastReloadAt !== null &&
        now - lastReloadAt >= 0 &&
        now - lastReloadAt < PRELOAD_RELOAD_COOLDOWN_MS) ||
      !writePreloadReloadTimestamp(now)
    ) {
      if (isMounted) {
        swUpdate.notifyUpdateAvailable({ forceResurface: true });
      } else {
        markBootWatchdogDone();
        renderStartupRecoveryCard(document.getElementById("app"), reload);
      }
      return;
    }
    try {
      swRegistration?.waiting?.postMessage({ type: "SKIP_WAITING" });
    } catch {
      // benign-catch: ignore postMessage failures on detached service workers
    }
    reload();
  };

  window.addEventListener("error", onWindowError);
  window.addEventListener("unhandledrejection", onUnhandledRejection);
  window.addEventListener("vite:preloadError", onVitePreloadError);

  const mountAppNow = (): void => {
    if (isDisposed) return;
    const root = document.getElementById("app");
    try {
      if (!root) {
        throw new Error("Root container #app not found");
      }
      unmountApp = mount(root);
      isMounted = true;
      markBootWatchdogDone();
      schedulePreloadGuardCleanup();
      cancelPostPaintHydration = schedulePostPaint(() => {
        cancelPostPaintHydration = null;
        if (isDisposed) return;
        void pwaInstall.hydrate();
        void deferredSwUpdate?.hydrate();
        void loadDiagnosticsModule();
        void loadErrorReporterModule();
        void import("@/telemetry/rum")
          .then((mod) => {
            if (isDisposed || !mod) return;
            disposeRum = mod.initRumTelemetry({ sessionId: getTelemetrySessionId() });
          })
          .catch((err) => {
            reportDiagnostic("app.rum_init", err, {
              failureStage: "rum_init",
              errorKind: classifyErrorKind(err),
            });
          });
      });
      cancelSwRegistration = scheduleDeferredServiceWorkerRegistration(
        () => {
          cancelSwRegistration = null;
          if (isDisposed) return;
          void registerSw()
            .then((registration) => {
              if (!isDisposed) {
                swRegistration = registration;
                swUpdate.attachRegistration(registration);
              }
            })
            .catch((err) => {
              reportDiagnostic("app.sw_register", err, {
                failureStage: "sw_register",
                errorKind: classifyErrorKind(err),
              });
            });
        },
        { immediate: !(options.deferServiceWorkerRegistration ?? !isVitest) },
      );
    } catch (err) {
      reportClientError({
        kind: "mount_error",
        error: err,
        phase: "boot",
      });
      void loadDiagnosticsModule();
      markBootWatchdogDone();
      renderStartupRecoveryCard(root, reload);
    }
  };

  const bootstrap = (): void => {
    const initialLocale = resolveInitialLocale();
    applyDocumentLocale(initialLocale);
    if (initialLocale === "en" && !isEnglishCatalogLoaded()) {
      void setLocale("en", { persist: false })
        .catch((err) => {
          reportDiagnostic("i18n.locale_load", err, {
            failureStage: "boot_locale_load",
            errorKind: classifyErrorKind(err),
          });
          applyDocumentLocale("he");
        })
        .finally(() => {
          mountAppNow();
        });
      return;
    }
    if (initialLocale === "en") {
      void setLocale("en", { persist: false });
    }
    mountAppNow();
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrap, { once: true });
  } else {
    bootstrap();
  }

  return () => {
    isDisposed = true;
    window.removeEventListener("error", onWindowError);
    window.removeEventListener("unhandledrejection", onUnhandledRejection);
    window.removeEventListener("vite:preloadError", onVitePreloadError);
    document.removeEventListener("DOMContentLoaded", bootstrap);
    clearGuardTimer();
    cancelPostPaintHydration?.();
    cancelPostPaintHydration = null;
    cancelSwRegistration?.();
    cancelSwRegistration = null;
    swRegistration = null;
    if (ownsSwUpdate) {
      swUpdate.dispose();
    }
    disposeRum?.();
    disposeRum = null;
    disposeDiagnosticSink?.();
    disposeDiagnosticSink = null;
    unmountApp?.();
    unmountApp = null;
    pwaInstall.dispose();
    const existingBanner = document.getElementById("namesis-runtime-error-banner");
    if (existingBanner) {
      safeHideRuntimeBannerPopover(existingBanner);
      existingBanner.remove();
    }
  };
}

if (!isVitest) {
  initAppBootstrap();
}
