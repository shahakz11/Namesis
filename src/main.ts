import "@/styles/main.css";
import {
  applyDocumentLocale,
  getLocaleDir,
  isEnglishCatalogLoaded,
  resolveInitialLocale,
  setLocale,
  t,
} from "@/i18n";
import { mountNamesisApp } from "@/ui/app";

export interface NamesisBootController {
  mounted: boolean;
  timerId: number | null;
  markMounted: () => void;
  showFailure: () => void;
}

declare global {
  interface Window {
    __NAMESIS_BOOT__?: NamesisBootController;
  }
}

export type BootstrapMountCleanup = (() => void) & {
  hasActiveUnpersistedSession?: () => boolean;
};

export interface BootstrapOptions {
  mount?: (root: HTMLElement) => BootstrapMountCleanup;
  reload?: () => void;
  hasActiveUnpersistedSession?: () => boolean;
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
    return null;
  }
}

function writePreloadReloadTimestamp(timestamp: number): boolean {
  try {
    window.sessionStorage.setItem(PRELOAD_RELOAD_STORAGE_KEY, String(timestamp));
    return true;
  } catch {
    return false;
  }
}

function clearPreloadReloadTimestamp(): void {
  try {
    window.sessionStorage.removeItem(PRELOAD_RELOAD_STORAGE_KEY);
  } catch {
    // Ignore restricted sessionStorage environments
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

export function renderStartupRecoveryCard(
  container: HTMLElement | null,
  reload: () => void = defaultReload,
): HTMLElement {
  const target = container ?? document.body;

  const shell = document.createElement("div");
  shell.id = "namesis-startup-recovery";
  shell.className = "namesis-boot-shell";
  shell.setAttribute("role", "alert");
  shell.setAttribute("aria-live", "assertive");
  shell.setAttribute("dir", getLocaleDir());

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
  heading.textContent = t("rec.head");

  const description = document.createElement("p");
  description.className = "namesis-boot-text";
  description.textContent = t("rec.desc");

  const reloadBtn = document.createElement("button");
  reloadBtn.id = "namesis-recovery-reload-btn";
  reloadBtn.type = "button";
  reloadBtn.className = "namesis-boot-btn";
  reloadBtn.appendChild(createRefreshIcon(20));
  const btnLabel = document.createElement("span");
  btnLabel.textContent = t("rec.reload");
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
        isOpen = false;
      }
    }
    if (isOpen) {
      try {
        banner.hidePopover();
      } catch {
        // Ignore if already closed
      }
      delete banner.dataset.popoverOpen;
    }
  }
  try {
    banner.showPopover();
    banner.dataset.popoverOpen = "true";
  } catch {
    delete banner.dataset.popoverOpen;
  }
}

function safeHideRuntimeBannerPopover(banner: HTMLElement): void {
  if (typeof banner.hidePopover === "function") {
    try {
      banner.hidePopover();
    } catch {
      // Ignore if already closed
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
  const existing = document.getElementById("namesis-runtime-error-banner");
  if (existing) {
    existing.setAttribute("dir", getLocaleDir());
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
  banner.setAttribute("dir", getLocaleDir());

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
  text.textContent = t("rec.runtime");

  content.append(iconWrap, text);

  const actions = document.createElement("div");
  actions.className = "namesis-error-banner-actions";

  const reloadBtn = document.createElement("button");
  reloadBtn.id = "namesis-banner-reload-btn";
  reloadBtn.type = "button";
  reloadBtn.className = "namesis-error-banner-reload";
  reloadBtn.textContent = t("rec.reload");
  reloadBtn.addEventListener("click", () => {
    reload();
  });

  const dismissBtn = document.createElement("button");
  dismissBtn.id = "namesis-banner-dismiss-btn";
  dismissBtn.type = "button";
  dismissBtn.className = "namesis-error-banner-dismiss";
  dismissBtn.setAttribute("aria-label", t("rec.dismissAria"));
  dismissBtn.textContent = t("rec.dismiss");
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
  const mount =
    options.mount ?? ((rootEl: HTMLElement) => mountNamesisApp(rootEl, { reloadPage: reload }));

  let isMounted = false;
  let isDisposed = false;
  let unmountApp: BootstrapMountCleanup | null = null;
  let preloadGuardClearTimer: number | null = null;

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

  const handleFailure = (info: { message?: string; filename?: string; error?: unknown }): void => {
    if (!isMounted) {
      markBootWatchdogDone();
      const root = document.getElementById("app");
      renderStartupRecoveryCard(root, reload);
      return;
    }

    if (isBenignRuntimeError(info)) {
      return;
    }

    showRuntimeRecoveryBanner(reload);
  };

  const onWindowError = (event: ErrorEvent): void => {
    handleFailure({
      message: event.message,
      filename: event.filename,
      error: event.error,
    });
  };

  const onUnhandledRejection = (event: PromiseRejectionEvent): void => {
    handleFailure({
      error: event.reason,
    });
  };

  const shouldSuppressPreloadReload = (): boolean => {
    if (options.hasActiveUnpersistedSession) {
      return options.hasActiveUnpersistedSession();
    }
    return Boolean(unmountApp?.hasActiveUnpersistedSession?.());
  };

  const onVitePreloadError = (event: Event): void => {
    if (shouldSuppressPreloadReload()) {
      event.preventDefault();
      return;
    }
    const now = Date.now();
    const lastReloadAt = readPreloadReloadTimestamp();
    if (
      lastReloadAt !== null &&
      now - lastReloadAt >= 0 &&
      now - lastReloadAt < PRELOAD_RELOAD_COOLDOWN_MS
    ) {
      return;
    }
    if (!writePreloadReloadTimestamp(now)) {
      return;
    }
    event.preventDefault();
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
    } catch {
      markBootWatchdogDone();
      renderStartupRecoveryCard(root, reload);
    }
  };

  const bootstrap = (): void => {
    const initialLocale = resolveInitialLocale();
    applyDocumentLocale(initialLocale);
    if (initialLocale === "en" && !isEnglishCatalogLoaded()) {
      void setLocale("en", { persist: false })
        .catch(() => {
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
    unmountApp?.();
    unmountApp = null;
    const existingBanner = document.getElementById("namesis-runtime-error-banner");
    if (existingBanner) {
      safeHideRuntimeBannerPopover(existingBanner);
      existingBanner.remove();
    }
  };
}

const isVitest = typeof globalThis === "object" && "__vitest_worker__" in globalThis;
if (!isVitest) {
  initAppBootstrap();
}
