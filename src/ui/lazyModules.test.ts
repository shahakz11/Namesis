import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as i18n from "@/i18n";
import { deferredHeCatalog } from "@/i18n/deferredHe";
import { heCatalog } from "@/i18n/he";
import { saveSoloCareerStats } from "@/network/matchRecorder";
import { mountNamesisApp } from "@/ui/app";
import * as avatarPicker from "@/ui/components/avatarPicker";
import * as dailyChallengeBanner from "@/ui/components/dailyChallengeBanner";
import * as hostStatusBanner from "@/ui/components/hostStatusBanner";
import * as nameInsightsCard from "@/ui/components/nameInsights/nameInsightsCard";
import * as reactions from "@/ui/components/reactions";
import * as soloCareerStrip from "@/ui/components/soloCareerStrip";
import { registerLoadedDeferredModules } from "@/ui/lazyModules";
import {
  avatarPickerLoader,
  dailyChallengeBannerLoader,
  hostStatusBannerLoader,
  nameInsightsCardLoader,
  reactionsLoader,
  soloCareerStripLoader,
} from "@/ui/loaders/componentLoaders";

const HEBREW_CHAR_RE = /[\u0590-\u05FF]/;

function seedSoloStats(): void {
  saveSoloCareerStats(
    {
      version: 1,
      gamesPlayed: 5,
      wins: 3,
      currentStreak: 2,
      bestStreak: 3,
      bestScore: 340,
      rarestName: { name: "Ada", count: 42 },
      updatedAt: Date.now(),
    },
    "IL",
  );
}

describe("deferred English gating for lazy UI loaders and Home screen", () => {
  let root: HTMLDivElement;
  let cleanup: (() => void) | null = null;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    window.localStorage.clear();
    i18n.resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });
    root = document.createElement("div");
    root.id = "app";
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    vi.restoreAllMocks();
    document.body.replaceChildren();
    window.localStorage.clear();
    window.history.replaceState({}, "", "/");
    i18n.resetI18nForTests();
    i18n.registerHeCatalog(deferredHeCatalog);
    registerLoadedDeferredModules({
      avatarPicker,
      nameInsightsCard,
      reactions,
      hostStatusBanner,
      dailyChallengeBanner,
      soloCareerStrip,
    });
  });

  it("marks all six lazy UI component loaders with requiresDeferredEn and guards synchronous get()", async () => {
    const loaders = [
      avatarPickerLoader,
      nameInsightsCardLoader,
      reactionsLoader,
      hostStatusBannerLoader,
      dailyChallengeBannerLoader,
      soloCareerStripLoader,
    ];

    for (const loader of loaders) {
      expect(loader.requiresDeferredEn).toBe(true);
      expect(loader.requiresDeferredHe).toBe(true);
      // With deferredHe unloaded in Hebrew, get() must return null
      expect(loader.get()).toBeNull();
    }

    // Once deferredHe is loaded, cached modules are returned synchronously in Hebrew
    await i18n.ensureDeferredHebrewCatalog();
    expect(i18n.isDeferredHebrewCatalogLoaded()).toBe(true);

    for (const loader of loaders) {
      expect(loader.get()).not.toBeNull();
    }

    // Switch to English without deferredEn loaded -> get() must return null
    await i18n.setLocale("en", { persist: false, includeDeferred: false });
    expect(i18n.isDeferredEnglishCatalogLoaded()).toBe(false);

    for (const loader of loaders) {
      expect(loader.get()).toBeNull();
    }

    // Once deferredEn is loaded, get() resumes returning the cached module
    await i18n.ensureDeferredEnglishCatalog();
    expect(i18n.isDeferredEnglishCatalogLoaded()).toBe(true);

    for (const loader of loaders) {
      expect(loader.get()).not.toBeNull();
    }
  });

  it("renders solo stats strip and Daily Challenge banner in English only on English Home boot", async () => {
    seedSoloStats();
    window.history.replaceState({}, "", "/?daily=2026-12-30&c=IL&target=380&by=Alex");
    await i18n.setLocale("en", { persist: false, includeDeferred: false });
    expect(i18n.isDeferredEnglishCatalogLoaded()).toBe(false);

    cleanup = mountNamesisApp(root);

    await vi.waitFor(() => {
      expect(root.querySelector("#home-solo-stats-strip")).not.toBeNull();
      expect(root.querySelector("#home-daily-challenge-banner")).not.toBeNull();
    });

    const soloStripText = root.querySelector("#home-solo-stats-strip")?.textContent ?? "";
    expect(soloStripText).toContain("Your Solo Stats");
    expect(soloStripText).toContain("Personal Best");
    expect(soloStripText).toContain("Games");
    expect(soloStripText).toContain("Win Rate");
    expect(soloStripText).toContain("Rarest Name");
    expect(HEBREW_CHAR_RE.test(soloStripText)).toBe(false);

    const dailyBannerText = root.querySelector("#home-daily-challenge-banner")?.textContent ?? "";
    expect(dailyBannerText).toContain("Daily Challenge");
    expect(dailyBannerText).toContain("Alex");
    expect(dailyBannerText).toContain("Target to beat");
    expect(dailyBannerText).toContain("Accept Daily Challenge");
    expect(HEBREW_CHAR_RE.test(dailyBannerText)).toBe(false);
  });

  it("renders Avatar Picker in English immediately after English Home boot and after Hebrew-to-English switch", async () => {
    // 1. Immediate open after English boot with deferredEn initially unloaded
    await i18n.setLocale("en", { persist: false, includeDeferred: false });
    expect(i18n.isDeferredEnglishCatalogLoaded()).toBe(false);

    cleanup = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-home-avatar-toggle")?.click();

    await vi.waitFor(() => {
      const picker = root.querySelector<HTMLElement>("#home-avatar-picker");
      expect(picker).not.toBeNull();
      expect(picker?.hidden).toBe(false);
      expect(picker?.textContent).toContain("Choose Avatar");
    });

    const pickerTextEn = root.querySelector("#home-avatar-picker")?.textContent ?? "";
    expect(pickerTextEn).toContain("Random");
    expect(pickerTextEn).toContain("Ring color");
    expect(HEBREW_CHAR_RE.test(pickerTextEn)).toBe(false);

    cleanup();
    cleanup = null;

    // 2. Hebrew-to-English switch on Home -> open Avatar Picker
    i18n.resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });
    cleanup = mountNamesisApp(root);

    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
    await vi.waitFor(() => {
      expect(i18n.getLocale()).toBe("en");
    });

    root.querySelector<HTMLButtonElement>("#btn-home-avatar-toggle")?.click();
    await vi.waitFor(() => {
      const picker = root.querySelector<HTMLElement>("#home-avatar-picker");
      expect(picker).not.toBeNull();
      expect(picker?.hidden).toBe(false);
      expect(picker?.textContent).toContain("Choose Avatar");
    });

    const pickerTextAfterSwitch = root.querySelector("#home-avatar-picker")?.textContent ?? "";
    expect(HEBREW_CHAR_RE.test(pickerTextAfterSwitch)).toBe(false);
  });

  it("refreshes mounted fallback UI to English after a transient deferredEn failure while preserving inputs and switcher focus", async () => {
    seedSoloStats();
    i18n.registerHeCatalog(deferredHeCatalog);
    await i18n.setLocale("en", { persist: false, includeDeferred: false });

    const ensureSpy = vi
      .spyOn(i18n, "ensureDeferredEnglishCatalog")
      .mockRejectedValueOnce(new Error("Transient deferredEn failure"));

    cleanup = mountNamesisApp(root);

    // Mounted with Hebrew fallback due to transient failure
    await vi.waitFor(() => {
      expect(root.querySelector("#home-solo-stats-strip")).not.toBeNull();
    });
    expect(root.querySelector("#home-solo-stats-strip")?.textContent).toContain(
      deferredHeCatalog.sH,
    );

    // Populate inputs and focus language switcher before retry completes
    const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick");
    const langBtn = root.querySelector<HTMLButtonElement>("#btn-lang-switcher");
    expect(roomInput).not.toBeNull();
    expect(nickInput).not.toBeNull();
    expect(langBtn).not.toBeNull();

    if (roomInput) {
      roomInput.value = "K7P2M";
      roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (nickInput) {
      nickInput.value = "Alex";
      nickInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    langBtn?.focus();
    expect(document.activeElement).toBe(langBtn);

    // Restore and retry ensureDeferredEnglishCatalog -> refreshes mounted UI to English
    ensureSpy.mockRestore();
    await i18n.ensureDeferredEnglishCatalog();

    await vi.waitFor(() => {
      expect(root.querySelector("#home-solo-stats-strip")?.textContent).toContain(
        "Your Solo Stats",
      );
    });
    expect(
      HEBREW_CHAR_RE.test(root.querySelector("#home-solo-stats-strip")?.textContent ?? ""),
    ).toBe(false);
    expect(root.querySelector<HTMLInputElement>("#inp-room")?.value).toBe("K7P2M");
    expect(root.querySelector<HTMLInputElement>("#inp-nick")?.value).toBe("Alex");
    expect(document.activeElement).toBe(root.querySelector("#btn-lang-switcher"));
  });

  it("refreshes mounted fallback UI to English on a native English session (empty extraHeCatalog) after retry while preserving inputs and focus", async () => {
    seedSoloStats();
    await i18n.setLocale("en", { persist: false, includeDeferred: false });
    expect(i18n.hasExtraHeCatalog()).toBe(false);
    expect(i18n.isDeferredHebrewCatalogLoaded()).toBe(false);

    const ensureSpy = vi
      .spyOn(i18n, "ensureDeferredEnglishCatalog")
      .mockRejectedValueOnce(new Error("Transient native English deferredEn failure"));

    cleanup = mountNamesisApp(root);

    // Mounted with raw key fallback because extraHeCatalog is empty on a native English session
    await vi.waitFor(() => {
      expect(root.querySelector("#home-solo-stats-strip")).not.toBeNull();
    });
    expect(root.querySelector("#home-solo-stats-strip")?.textContent).toContain("sH");
    expect(i18n.hasExtraHeCatalog()).toBe(false);
    expect(i18n.isDeferredHebrewCatalogLoaded()).toBe(false);

    // Populate inputs and focus language switcher before retry completes
    const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick");
    const langBtn = root.querySelector<HTMLButtonElement>("#btn-lang-switcher");
    expect(roomInput).not.toBeNull();
    expect(nickInput).not.toBeNull();
    expect(langBtn).not.toBeNull();

    if (roomInput) {
      roomInput.value = "K7P2M";
      roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (nickInput) {
      nickInput.value = "Alex";
      nickInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
    langBtn?.focus();
    expect(document.activeElement).toBe(langBtn);

    // Restore and retry ensureDeferredEnglishCatalog -> refreshes mounted UI to English
    ensureSpy.mockRestore();
    await i18n.ensureDeferredEnglishCatalog();

    await vi.waitFor(() => {
      expect(root.querySelector("#home-solo-stats-strip")?.textContent).toContain(
        "Your Solo Stats",
      );
    });
    const refreshedText = root.querySelector("#home-solo-stats-strip")?.textContent ?? "";
    expect(refreshedText).not.toContain("sH");
    expect(HEBREW_CHAR_RE.test(refreshedText)).toBe(false);
    expect(i18n.hasExtraHeCatalog()).toBe(false);
    expect(i18n.isDeferredHebrewCatalogLoaded()).toBe(false);
    expect(root.querySelector<HTMLInputElement>("#inp-room")?.value).toBe("K7P2M");
    expect(root.querySelector<HTMLInputElement>("#inp-nick")?.value).toBe("Alex");
    expect(document.activeElement).toBe(root.querySelector("#btn-lang-switcher"));
  });

  it("passes includeDeferred when switching to English on Home with deferred widgets and shows error toast on failure", async () => {
    seedSoloStats();
    cleanup = mountNamesisApp(root);

    await vi.waitFor(() => {
      expect(root.querySelector("#home-solo-stats-strip")).not.toBeNull();
    });

    const setLocaleSpy = vi
      .spyOn(i18n, "setLocale")
      .mockRejectedValueOnce(new Error("Simulated locale chunk error"));

    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();

    await vi.waitFor(() => {
      expect(root.querySelector("#toast-banner")?.textContent).toContain(
        heCatalog["nav.langLoadErr"],
      );
    });
    expect(setLocaleSpy).toHaveBeenCalledWith("en", { includeDeferred: true });
    expect(i18n.getLocale()).toBe("he");
    expect(document.documentElement.lang).toBe("he");
    expect(root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.disabled).toBe(false);
    expect(
      root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.getAttribute("aria-busy"),
    ).toBeNull();
  });

  it("guards #btn-lang-switcher with disabled/aria-busy during pending setLocale, ignores double-clicks, and recovers cleanly on rejection", async () => {
    cleanup = mountNamesisApp(root);

    let rejectSwitch: ((reason?: unknown) => void) | undefined;
    const setLocaleSpy = vi.spyOn(i18n, "setLocale").mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSwitch = reject;
        }),
    );

    const switcher = root.querySelector<HTMLButtonElement>("#btn-lang-switcher")!;
    expect(switcher.disabled).toBe(false);
    expect(switcher.getAttribute("aria-busy")).toBeNull();

    // First click locks the switcher in busy/disabled state
    switcher.focus();
    switcher.click();

    expect(setLocaleSpy).toHaveBeenCalledTimes(1);
    expect(switcher.disabled).toBe(true);
    expect(switcher.getAttribute("aria-busy")).toBe("true");

    // Rapid second click while pending is ignored cleanly
    switcher.click();
    switcher.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(setLocaleSpy).toHaveBeenCalledTimes(1);

    // Reject the pending catalog import -> restores interactive state, keeps Hebrew, shows toast + polite announcement
    expect(rejectSwitch).toBeDefined();
    (rejectSwitch as ((reason?: unknown) => void) | undefined)?.(
      new Error("Simulated English chunk network failure"),
    );

    await vi.waitFor(() => {
      expect(switcher.disabled).toBe(false);
      expect(switcher.getAttribute("aria-busy")).toBeNull();
      expect(root.querySelector("#toast-banner")?.textContent).toContain(
        heCatalog["nav.langLoadErr"],
      );
    });
    expect(switcher.dataset.uiLocale).toBe("he");
    expect(i18n.getLocale()).toBe("he");
    expect(document.documentElement.lang).toBe("he");
    const politeTexts = Array.from(
      root.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'),
    )
      .map((node) => node.textContent ?? "")
      .join(" ");
    expect(politeTexts).toContain(heCatalog["nav.langLoadErr"]);

    // Subsequent retry succeeds cleanly
    setLocaleSpy.mockRestore();
    switcher.click();
    await vi.waitFor(() => {
      expect(i18n.getLocale()).toBe("en");
      expect(switcher.disabled).toBe(false);
      expect(switcher.getAttribute("aria-busy")).toBeNull();
      expect(switcher.dataset.uiLocale).toBe("en");
    });
  });
});
