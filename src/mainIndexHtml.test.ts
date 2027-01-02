import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { __resetDiagnosticsForTests, reportDiagnostic } from "@/telemetry/diagnostics";
import { initAppBootstrap, renderStartupRecoveryCard } from "./main";

vi.mock("@/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/i18n")>();
  return {
    ...actual,
    setLocale: vi.fn(actual.setLocale),
  };
});

describe("index.html async fonts, pre-paint localization, noscript, and PWA metadata", () => {
  const indexHtml = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
  const manifestJson = JSON.parse(
    readFileSync(resolve(process.cwd(), "public/manifest.webmanifest"), "utf8"),
  ) as Record<string, unknown>;

  it("removes all Google Fonts references while keeping Rubik in the boot font stack", () => {
    expect(indexHtml).not.toContain("fonts.googleapis.com");
    expect(indexHtml).not.toContain("fonts.gstatic.com");
    expect(indexHtml).toContain('font-family: "Rubik"');
  });

  it("includes an ES5-safe pre-paint locale script before #namesis-boot-styles exposing window.__NAMESIS_LOCALE__", () => {
    const bootStylesIndex = indexHtml.indexOf('id="namesis-boot-styles"');
    const headBeforeBootStyles = indexHtml.slice(0, bootStylesIndex);
    const scriptMatch = headBeforeBootStyles.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    const prePaintScript = scriptMatch![1] ?? "";

    expect(prePaintScript).toContain('getItem("namesis_ui_lang_v1")');
    expect(prePaintScript).toContain("navigator.language");
    expect(prePaintScript).toContain("window.__NAMESIS_LOCALE__");
    expect(prePaintScript).toContain("document.documentElement.lang");
    expect(prePaintScript).toContain("document.documentElement.dir");
    // Must stay ES5-safe for legacy browsers
    expect(prePaintScript).not.toContain("=>");
    expect(prePaintScript).not.toMatch(/\b(?:const|let)\s+/);
    expect(prePaintScript).not.toContain("?.");
    expect(prePaintScript).not.toContain(".startsWith(");
  });

  it("includes an ES5-safe compatibility check, nomodule fallback, and plain inline-CSS localized browser banner", () => {
    expect(indexHtml).toContain('id="namesis-browser-banner"');
    expect(indexHtml).toContain('CSS.supports("color", "oklch(0.5 0.1 180)")');
    expect(indexHtml).toContain('CSS.supports("color", "color-mix(in oklab, white, black)")');
    expect(indexHtml).toMatch(/<script\s+nomodule>/);
    expect(indexHtml).toContain("Your browser is too old to run Namesis");

    const bannerMatch = indexHtml.match(
      /<div[\s\S]*?id="namesis-browser-banner"[\s\S]*?<\/div>\s*<\/div>/,
    );
    expect(bannerMatch).not.toBeNull();
    const bannerHtml = bannerMatch![0];
    expect(bannerHtml).toContain('dir="rtl"');
    expect(bannerHtml).toContain('role="alert"');
    expect(bannerHtml).not.toContain("direction:rtl");
    expect(bannerHtml).not.toContain("text-align:right");
    expect(bannerHtml).toContain("text-align:start");
    expect(bannerHtml).not.toContain("oklch(");
    expect(bannerHtml).not.toContain("color-mix(");
    expect(bannerHtml).not.toMatch(/\bclass="/);
  });

  it("localizes #namesis-boot-shell and 5-second watchdog #namesis-boot-error for English and Hebrew", () => {
    expect(indexHtml).toContain('id="namesis-boot-shell"');
    expect(indexHtml).toContain('id="namesis-boot-text"');
    expect(indexHtml).toContain("Loading game...");
    expect(indexHtml).toContain("Game failed to load");
    expect(indexHtml).toContain("Reload page");
    expect(indexHtml).toContain("המשחק לא נטען");
    expect(indexHtml).toContain("רענן עמוד");
  });

  it("provides a bilingual <noscript> fallback with Hebrew RTL and English LTR copy", () => {
    const noscriptMatches = [...indexHtml.matchAll(/<noscript>([\s\S]*?)<\/noscript>/g)];
    const bodyNoscript = noscriptMatches[noscriptMatches.length - 1]?.[1] ?? "";
    expect(bodyNoscript).toContain('dir="rtl" lang="he"');
    expect(bodyNoscript).toContain('dir="ltr" lang="en"');
    expect(bodyNoscript).toContain("נדרש JavaScript כדי לשחק");
    expect(bodyNoscript).toContain("JavaScript is required to play");
    expect(bodyNoscript).toContain("רענן עמוד");
    expect(bodyNoscript).toContain("Reload page");
    // Enriched bilingual game guide: 5-round gameplay, all 8 official datasets, and 3 game modes
    expect(bodyNoscript).toContain("5 סיבובים");
    expect(bodyNoscript).toContain("למ״ס");
    expect(bodyNoscript).toContain("U.S. SSA");
    expect(bodyNoscript).toContain("UK ONS");
    expect(bodyNoscript).toContain("France INSEE");
    expect(bodyNoscript).toContain("Statistics Canada");
    expect(bodyNoscript).toContain("CSO Ireland");
    expect(bodyNoscript).toContain("Swiss BFS");
    expect(bodyNoscript).toContain("Statistik Austria");
    expect(bodyNoscript).toContain("אתגר יומי");
    expect(bodyNoscript).toContain("Solo Quick Play");
    expect(bodyNoscript).toContain("Daily Challenge");
    expect(bodyNoscript).toContain("Multiplayer Party Rooms");
    expect(bodyNoscript).toContain("Israeli Central Bureau of Statistics (CBS)");
    expect(bodyNoscript).toContain("U.S. Social Security Administration (SSA)");
    expect(bodyNoscript).toContain("UK Office for National Statistics (ONS)");
  });

  it("includes a visible bilingual #namesis-static-overview inside #app with >= 40 crawlable words", () => {
    const parsed = new DOMParser().parseFromString(indexHtml, "text/html");
    const appEl = parsed.getElementById("app");
    const overviewEl = parsed.getElementById("namesis-static-overview");

    expect(appEl).not.toBeNull();
    expect(overviewEl).not.toBeNull();
    expect(overviewEl?.parentElement).toBe(appEl);
    expect(parsed.getElementById("namesis-boot-shell")?.contains(overviewEl)).toBe(false);
    expect(parsed.getElementById("namesis-browser-banner")?.contains(overviewEl)).toBe(false);

    // Must contain both Hebrew RTL and English LTR semantic sections
    const heOverview = overviewEl?.querySelector('[dir="rtl"][lang="he"]');
    const enOverview = overviewEl?.querySelector('[dir="ltr"][lang="en"]');
    expect(heOverview).not.toBeNull();
    expect(enOverview).not.toBeNull();

    const overviewText = (overviewEl?.textContent ?? "").replace(/\s+/g, " ").trim();
    const heOverviewText = (heOverview?.textContent ?? "").replace(/\s+/g, " ").trim();
    const enOverviewText = (enOverview?.textContent ?? "").replace(/\s+/g, " ").trim();
    const wordCount = overviewText.split(/\s+/).filter(Boolean).length;
    expect(wordCount).toBeGreaterThanOrEqual(40);

    // Core gameplay, all 8 official datasets, and all 3 modes
    expect(heOverviewText).toContain("משחק השמות הנדירים");
    expect(heOverviewText).toContain("5 סיבובים");
    expect(heOverviewText).toContain("למ״ס");
    expect(heOverviewText).toContain("U.S. SSA");
    expect(heOverviewText).toContain("UK ONS");
    expect(heOverviewText).toContain("France INSEE");
    expect(heOverviewText).toContain("Statistics Canada");
    expect(heOverviewText).toContain("CSO Ireland");
    expect(heOverviewText).toContain("Swiss BFS");
    expect(heOverviewText).toContain("Statistik Austria");
    expect(heOverviewText).toContain("משחק יחיד מהיר מול בוטים");
    expect(heOverviewText).toContain("אתגר יומי");
    expect(heOverviewText).toContain("מסיבה מרובת משתתפים בזמן אמת");
    expect(enOverviewText).toContain("5 timed rounds");
    expect(enOverviewText).toContain("Solo Quick Play");
    expect(enOverviewText).toContain("Daily Challenge");
    expect(enOverviewText).toContain("Multiplayer Party Rooms");
    expect(enOverviewText).toContain("Israeli Central Bureau of Statistics (CBS)");
    expect(enOverviewText).toContain("U.S. Social Security Administration (SSA)");
    expect(enOverviewText).toContain("UK Office for National Statistics (ONS)");
    expect(enOverviewText).toContain("France INSEE");
    expect(enOverviewText).toContain("Statistics Canada");
    expect(enOverviewText).toContain("CSO Ireland");
    expect(enOverviewText).toContain("Swiss BFS");
    expect(enOverviewText).toContain("Statistik Austria");

    // Ensure static overview is visibly styled and never cloaked via hidden CSS
    expect(overviewEl?.hasAttribute("hidden")).toBe(false);
    const inlineStyle = overviewEl?.getAttribute("style") ?? "";
    expect(inlineStyle).not.toMatch(/display\s*:\s*none|visibility\s*:\s*hidden/i);
    const bootStylesText = parsed.getElementById("namesis-boot-styles")?.textContent ?? "";
    const overviewRuleMatch = bootStylesText.match(
      /(?:#namesis-static-overview|\.namesis-static-overview)\s*\{([^}]*)\}/,
    );
    expect(overviewRuleMatch).not.toBeNull();
    const overviewCss = overviewRuleMatch?.[1] ?? "";
    expect(overviewCss).not.toMatch(/display\s*:\s*none|visibility\s*:\s*hidden|left\s*:\s*-9999/i);
  });

  it("removes #namesis-static-overview cleanly from #app on initAppBootstrap mount and startup recovery", () => {
    const parsed = new DOMParser().parseFromString(indexHtml, "text/html");
    const staticApp = parsed.getElementById("app");
    expect(staticApp?.querySelector("#namesis-static-overview")).not.toBeNull();

    document.body.innerHTML = "";
    const mountedRoot = document.createElement("div");
    mountedRoot.id = "app";
    mountedRoot.innerHTML = staticApp?.innerHTML ?? "";
    document.body.appendChild(mountedRoot);

    expect(document.getElementById("namesis-static-overview")).not.toBeNull();

    const cleanup = initAppBootstrap({ reload: vi.fn() });
    try {
      expect(document.getElementById("namesis-static-overview")).toBeNull();
      expect(document.getElementById("namesis-boot-shell")).toBeNull();
      expect(mountedRoot.querySelector("#btn-solo-quick-play")).not.toBeNull();
    } finally {
      cleanup();
    }

    // Also verify renderStartupRecoveryCard removes #namesis-static-overview
    mountedRoot.innerHTML = staticApp?.innerHTML ?? "";
    expect(document.getElementById("namesis-static-overview")).not.toBeNull();
    renderStartupRecoveryCard(mountedRoot, vi.fn());
    expect(document.getElementById("namesis-static-overview")).toBeNull();
    expect(document.getElementById("namesis-startup-recovery")).not.toBeNull();
    document.body.innerHTML = "";
  });

  it("includes bilingual social metadata with og:locale:alternate en_US and direction-neutral bilingual PWA manifest", () => {
    expect(indexHtml).toContain('<meta property="og:locale" content="he_IL" />');
    expect(indexHtml).toContain('<meta property="og:locale:alternate" content="en_US" />');
    expect(indexHtml).toMatch(/<title>.*משחק השמות הנדירים.*Rare Names Party Game.*<\/title>/);

    expect("lang" in manifestJson).toBe(false);
    expect(manifestJson.dir).toBe("auto");
    expect(manifestJson.short_name).toBe("Namesis");
    expect(String(manifestJson.name)).toContain("משחק השמות הנדירים");
    expect(String(manifestJson.name)).toContain("Rare Names Party Game");
    expect(String(manifestJson.description)).toContain("משחק מסיבות");
    expect(String(manifestJson.description)).toContain("rare names party game");
  });

  it("dispatches one scrubbed boot_timeout beacon from the inline 5-second watchdog while preserving #namesis-boot-error", async () => {
    vi.useFakeTimers();
    const readBlob = (blob: Blob): Promise<string> =>
      new Promise((resolveBlob, rejectBlob) => {
        const reader = new FileReader();
        reader.onload = () => resolveBlob(String(reader.result ?? ""));
        reader.onerror = () => rejectBlob(reader.error ?? new Error("FileReader failed"));
        reader.readAsText(blob);
      });

    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const beaconCalls: Array<{ url: string; blob: Blob }> = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn((url: string, data: BodyInit | null | undefined) => {
        if (data instanceof Blob) {
          beaconCalls.push({ url, blob: data });
        }
        return true;
      }),
    });

    const parsed = new DOMParser().parseFromString(indexHtml, "text/html");
    const inlineScripts = Array.from(
      parsed.querySelectorAll("body > script:not([type]):not([nomodule])"),
    );
    const watchdogScript = inlineScripts[inlineScripts.length - 1]?.textContent ?? "";
    expect(watchdogScript).toContain("BOOT_TIMEOUT_MS");
    expect(watchdogScript).toContain("/api/telemetry");
    // Watchdog script must stay ES5-safe
    expect(watchdogScript).not.toContain("=>");
    expect(watchdogScript).not.toMatch(/\b(?:const|let)\s+/);

    try {
      document.body.innerHTML = '<div id="app"><div id="namesis-boot-shell"></div></div>';
      window.history.replaceState({}, "", "/play?room=ABCDE#secret");

      // Execute inline watchdog IIFE
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline boot watchdog script
      window.eval(watchdogScript);

      vi.advanceTimersByTime(5000);

      expect(document.getElementById("namesis-boot-error")).not.toBeNull();
      expect(beaconCalls).toHaveLength(1);

      // Calling showFailure() again must not dispatch a duplicate beacon
      window.__NAMESIS_BOOT__?.showFailure();
      expect(beaconCalls).toHaveLength(1);

      // Restore real timers before async FileReader reads the Blob in jsdom
      vi.useRealTimers();

      expect(beaconCalls[0]?.url).toBe("/api/telemetry");
      const raw = await readBlob(beaconCalls[0]!.blob);
      const payload = JSON.parse(raw) as Record<string, unknown>;
      expect(payload["v"]).toBe(1);
      expect(payload["kind"]).toBe("boot_timeout");
      expect(payload["name"]).toBe("BootTimeoutError");
      expect(payload["phase"]).toBe("boot");
      expect(payload["path"]).toBe("/play");
      expect(raw).not.toContain("ABCDE");
      expect(raw).not.toContain("?room=");
      expect(raw).not.toContain("#secret");
    } finally {
      vi.useRealTimers();
      window.history.replaceState({}, "", "/");
      document.body.innerHTML = "";
      delete window.__NAMESIS_BOOT__;
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it.each([
    {
      label: "localStorage opt-out (true)",
      setup: () => localStorage.setItem("namesis_telemetry_opt_out_v1", "true"),
      teardown: () => localStorage.removeItem("namesis_telemetry_opt_out_v1"),
    },
    {
      label: "localStorage opt-out (1)",
      setup: () => localStorage.setItem("namesis_telemetry_opt_out_v1", "1"),
      teardown: () => localStorage.removeItem("namesis_telemetry_opt_out_v1"),
    },
    {
      label: "navigator.doNotTrack === 1",
      setup: () =>
        Object.defineProperty(navigator, "doNotTrack", { configurable: true, value: "1" }),
      teardown: () =>
        Object.defineProperty(navigator, "doNotTrack", { configurable: true, value: null }),
    },
    {
      label: "window.doNotTrack === 1",
      setup: () => Object.defineProperty(window, "doNotTrack", { configurable: true, value: "1" }),
      teardown: () => {
        delete (window as { doNotTrack?: unknown }).doNotTrack;
      },
    },
    {
      label: "navigator.msDoNotTrack === 1",
      setup: () =>
        Object.defineProperty(navigator, "msDoNotTrack", { configurable: true, value: "1" }),
      teardown: () => {
        delete (navigator as { msDoNotTrack?: unknown }).msDoNotTrack;
      },
    },
    {
      label: "navigator.globalPrivacyControl === true",
      setup: () =>
        Object.defineProperty(navigator, "globalPrivacyControl", {
          configurable: true,
          value: true,
        }),
      teardown: () => {
        delete (navigator as { globalPrivacyControl?: unknown }).globalPrivacyControl;
      },
    },
  ])(
    "skips boot_timeout beacon (sendBeacon and fetch) when $label is active",
    ({ setup, teardown }) => {
      vi.useFakeTimers();
      const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
      const originalFetch = globalThis.fetch;
      const sendBeaconMock = vi.fn(() => true);
      const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));

      Object.defineProperty(navigator, "sendBeacon", {
        configurable: true,
        value: sendBeaconMock,
      });
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const parsed = new DOMParser().parseFromString(indexHtml, "text/html");
      const inlineScripts = Array.from(
        parsed.querySelectorAll("body > script:not([type]):not([nomodule])"),
      );
      const watchdogScript = inlineScripts[inlineScripts.length - 1]?.textContent ?? "";

      setup();
      try {
        document.body.innerHTML = '<div id="app"><div id="namesis-boot-shell"></div></div>';
        // biome-ignore lint/security/noGlobalEval: test executes repository's own inline boot watchdog script
        window.eval(watchdogScript);
        vi.advanceTimersByTime(5000);

        expect(document.getElementById("namesis-boot-error")).not.toBeNull();
        expect(sendBeaconMock).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        teardown();
        vi.useRealTimers();
        document.body.innerHTML = "";
        delete window.__NAMESIS_BOOT__;
        if (originalSendBeacon) {
          Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
        } else {
          delete (navigator as { sendBeacon?: unknown }).sendBeacon;
        }
        globalThis.fetch = originalFetch;
      }
    },
  );

  it("skips automatic diagnostic sink registration in Vitest by default and unregisters it on bootstrap cleanup when enabled", () => {
    __resetDiagnosticsForTests();
    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const sendBeaconSpy = vi.fn(() => true);
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: sendBeaconSpy,
    });

    try {
      document.body.innerHTML = '<div id="app"></div>';

      // Default Vitest bootstrap skips automatic diagnostic sink registration
      const defaultCleanup = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: vi.fn(),
      });
      reportDiagnostic("app.test_default", new Error("Should stay quiet in Vitest"), {
        level: "error",
      });
      expect(sendBeaconSpy).toHaveBeenCalledTimes(0);
      defaultCleanup();

      // Enabling diagnosticTelemetry registers the sink and bootstrap cleanup removes it
      const activeCleanup = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: vi.fn(),
        diagnosticTelemetry: { allowInTest: true, warnSampleRate: 1 },
      });
      reportDiagnostic("app.test_enabled", new Error("Forwarded during active bootstrap"), {
        level: "error",
      });
      expect(sendBeaconSpy).toHaveBeenCalledTimes(1);

      activeCleanup();
      reportDiagnostic("app.test_disposed", new Error("Not forwarded after cleanup"), {
        level: "error",
      });
      expect(sendBeaconSpy).toHaveBeenCalledTimes(1);
    } finally {
      __resetDiagnosticsForTests();
      document.body.innerHTML = "";
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });
});
