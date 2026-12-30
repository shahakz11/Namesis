import { afterEach, describe, expect, it, vi } from "vitest";
import { deferredHeCatalog } from "@/i18n/deferredHe";

describe("ensureDeferredEnglishCatalog telemetry and fallback refresh", () => {
  afterEach(() => {
    vi.doUnmock("@/i18n/deferredEn");
    vi.doUnmock("@/telemetry/bootBridge");
    vi.resetModules();
    window.localStorage.clear();
  });

  it("records deferredEn chunk telemetry on success and does not notify redundantly without fallback", async () => {
    vi.resetModules();
    const recordChunkLoad = vi.fn();
    vi.doMock("@/telemetry/bootBridge", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/telemetry/bootBridge")>();
      return {
        ...actual,
        recordChunkLoad,
      };
    });

    const i18n = await import("@/i18n");
    i18n.resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });
    await i18n.setLocale("en", { persist: false, includeDeferred: false });

    const listener = vi.fn();
    const unsubscribe = i18n.subscribeLocale(listener);

    // Module registers deferredHeCatalog during import, before any fallback t() call
    i18n.registerHeCatalog(deferredHeCatalog);
    await i18n.ensureDeferredEnglishCatalog();

    expect(i18n.isDeferredEnglishCatalogLoaded()).toBe(true);
    expect(recordChunkLoad).toHaveBeenCalledTimes(1);
    expect(recordChunkLoad).toHaveBeenCalledWith("deferredEn", expect.any(Number), "ok");
    expect(listener).not.toHaveBeenCalled();

    unsubscribe();
  });

  it("records error telemetry on transient failure and notifies listeners on retry after fallback", async () => {
    vi.resetModules();
    const recordChunkLoad = vi.fn();
    vi.doMock("@/telemetry/bootBridge", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/telemetry/bootBridge")>();
      return {
        ...actual,
        recordChunkLoad,
      };
    });
    vi.doMock("@/i18n/deferredEn", () => {
      throw new Error("Simulated transient deferredEn failure");
    });

    const i18n = await import("@/i18n");
    i18n.resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });
    i18n.registerHeCatalog(deferredHeCatalog);
    await i18n.setLocale("en", { persist: false, includeDeferred: false });

    const listener = vi.fn();
    const unsubscribe = i18n.subscribeLocale(listener);

    // First attempt fails and records error telemetry
    await expect(i18n.ensureDeferredEnglishCatalog()).rejects.toThrow();
    expect(i18n.isDeferredEnglishCatalogLoaded()).toBe(false);
    expect(recordChunkLoad).toHaveBeenCalledWith("deferredEn", expect.any(Number), "error");
    expect(listener).not.toHaveBeenCalled();

    // Component renders with Hebrew fallback while deferredEn is unavailable
    expect(i18n.t("sH")).toBe(deferredHeCatalog.sH);

    // Retry succeeds -> records ok telemetry and notifies locale listeners to refresh fallback UI
    vi.doUnmock("@/i18n/deferredEn");
    await i18n.ensureDeferredEnglishCatalog();

    expect(i18n.isDeferredEnglishCatalogLoaded()).toBe(true);
    expect(recordChunkLoad).toHaveBeenCalledWith("deferredEn", expect.any(Number), "ok");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith("en");
    expect(i18n.t("sH")).toBe("Your Solo Stats");

    unsubscribe();
  });

  it("notifies listeners once on native English retry when extraHeCatalog is empty", async () => {
    vi.resetModules();
    const recordChunkLoad = vi.fn();
    vi.doMock("@/telemetry/bootBridge", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/telemetry/bootBridge")>();
      return {
        ...actual,
        recordChunkLoad,
      };
    });
    vi.doMock("@/i18n/deferredEn", () => {
      throw new Error("Simulated transient native English deferredEn failure");
    });

    const i18n = await import("@/i18n");
    i18n.resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });
    await i18n.setLocale("en", { persist: false, includeDeferred: false });

    expect(i18n.hasExtraHeCatalog()).toBe(false);
    expect(i18n.isDeferredEnglishCatalogLoaded()).toBe(false);

    const listener = vi.fn();
    const unsubscribe = i18n.subscribeLocale(listener);

    // First attempt fails transiently
    await expect(i18n.ensureDeferredEnglishCatalog()).rejects.toThrow();
    expect(i18n.isDeferredEnglishCatalogLoaded()).toBe(false);
    expect(listener).not.toHaveBeenCalled();

    // Deferred lookup during native English session with empty extraHeCatalog
    expect(i18n.t("sH")).toBe("sH");

    // Retry succeeds -> notifies listener once even though extraHeCatalog is empty
    vi.doUnmock("@/i18n/deferredEn");
    await i18n.ensureDeferredEnglishCatalog();

    expect(i18n.isDeferredEnglishCatalogLoaded()).toBe(true);
    expect(i18n.hasExtraHeCatalog()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith("en");
    expect(i18n.t("sH")).toBe("Your Solo Stats");

    unsubscribe();
  });

  it("stays silent on native English deferred load when no deferred fallback lookup occurred", async () => {
    vi.resetModules();
    const i18n = await import("@/i18n");
    i18n.resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });
    await i18n.setLocale("en", { persist: false, includeDeferred: false });

    expect(i18n.hasExtraHeCatalog()).toBe(false);

    const listener = vi.fn();
    const unsubscribe = i18n.subscribeLocale(listener);

    // Core key lookup must not mark deferredEnglishFallbackRendered
    expect(i18n.t("nav.help")).toBeTruthy();

    await i18n.ensureDeferredEnglishCatalog();

    expect(i18n.isDeferredEnglishCatalogLoaded()).toBe(true);
    expect(listener).not.toHaveBeenCalled();

    unsubscribe();
  });
});
