import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCountryRarityExamples } from "@/data/countryRarityExamples";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import { HOST_SESSION_STORAGE_KEY, PLAYER_PROFILE_STORAGE_KEY } from "@/network/protocol";
import {
  getDailyChallengeStorageKey,
  getSoloCareerStatsStorageKey,
  HOW_TO_PLAY_SEEN_STORAGE_KEY,
} from "@/network/storageKeys";
import { GAME_COUNTRIES, type GameCountry } from "@/types";
import { mountNamesisApp } from "./app";
import { howToPlayModalLoader } from "./loaders/componentLoaders";
import { createHomeScreen } from "./screens/home";
import { createHomeRarityStrip } from "./screens/home/rarityStrip";

vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn(async () => "data:image/png;base64,MOCK_QR"),
  },
}));

vi.mock("canvas-confetti", () => {
  const confettiFn = Object.assign(
    vi.fn(() => null),
    { reset: vi.fn() },
  );
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return {
    default: confettiMock,
  };
});

describe("First-visit inline rarity strip onboarding", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
    root = document.createElement("div");
    document.body.innerHTML = "";
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    root.remove();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
  });

  it("lands directly on Home with no blocking modal, renders the inline rarity strip, persists dismissal, and transfers focus safely", async () => {
    const disposeFirst = mountNamesisApp(root);
    let strip: HTMLElement | null = null;
    await vi.waitFor(() => {
      strip = root.querySelector<HTMLElement>("#home-rarity-strip");
      expect(strip).not.toBeNull();
    });

    // No blocking auto-open modal on first visit
    expect(root.querySelector("dialog#modal-how-to-play")).toBeNull();
    expect(localStorage.getItem(HOW_TO_PLAY_SEEN_STORAGE_KEY)).toBeNull();

    // Positioned between .home-hero and the Daily Challenge card
    const hero = root.querySelector<HTMLElement>(".home-hero");
    const dailyCard = root.querySelector<HTMLElement>(".glass-card-daily");
    expect(hero).not.toBeNull();
    expect(dailyCard).not.toBeNull();
    expect(Boolean(hero!.compareDocumentPosition(strip!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
      true,
    );
    expect(
      Boolean(strip!.compareDocumentPosition(dailyCard!) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    // Displays active country's 3 rarity examples, counts, badges, and duplicate warning
    const names = [...strip!.querySelectorAll<HTMLElement>("[data-rarity-example-name]")];
    const counts = [...strip!.querySelectorAll<HTMLElement>("[data-rarity-example-count]")];
    const badges = [...strip!.querySelectorAll<HTMLElement>("[data-rarity-example-badge]")];
    expect(names.map((el) => el.textContent)).toEqual(["דוד", "עתליה", "מתושלח"]);
    expect(names.every((el) => el.getAttribute("dir") === "rtl")).toBe(true);
    expect(names.every((el) => el.getAttribute("lang") === "he")).toBe(true);
    expect(counts).toHaveLength(3);
    expect(badges).toHaveLength(3);
    expect(strip!.querySelector("#home-rarity-strip-subtitle")?.textContent).toContain("0");

    // Dismiss button has >=44x44px hit-target classes, transfers focus safely, and persists seen flag
    const dismissBtn = strip!.querySelector<HTMLButtonElement>("#btn-rarity-strip-dismiss")!;
    expect(dismissBtn.className).toContain("min-w-[44px]");
    expect(dismissBtn.className).toContain("min-h-[44px]");
    dismissBtn.focus();
    expect(document.activeElement).toBe(dismissBtn);

    dismissBtn.click();
    expect(root.querySelector("#home-rarity-strip")).toBeNull();
    expect(localStorage.getItem(HOW_TO_PLAY_SEEN_STORAGE_KEY)).toBe("1");
    expect(document.activeElement).not.toBe(document.body);
    expect(root.contains(document.activeElement)).toBe(true);
    disposeFirst();

    // Subsequent mount keeps the strip hidden
    const disposeSecond = mountNamesisApp(root);
    await Promise.resolve();
    expect(root.querySelector("#home-rarity-strip")).toBeNull();
    expect(root.querySelector("dialog#modal-how-to-play")).toBeNull();
    disposeSecond();
  });

  it("persists HOW_TO_PLAY_SEEN_STORAGE_KEY when starting Daily Challenge, Solo, or Host room so returning home hides the strip", async () => {
    const startActions: Array<{ label: string; selector: string }> = [
      { label: "Daily Challenge", selector: "#btn-daily-challenge" },
      { label: "Solo match", selector: "#btn-solo-quick-play" },
      { label: "Host room", selector: "#btn-create-room" },
    ];

    for (const action of startActions) {
      localStorage.clear();
      const disposeFirst = mountNamesisApp(root);
      await vi.waitFor(() => {
        expect(root.querySelector("#home-rarity-strip"), action.label).not.toBeNull();
      });

      root.querySelector<HTMLButtonElement>(action.selector)!.click();
      expect(localStorage.getItem(HOW_TO_PLAY_SEEN_STORAGE_KEY), action.label).toBe("1");
      disposeFirst();

      // Returning home on a fresh mount suppresses the strip
      const disposeSecond = mountNamesisApp(root);
      await Promise.resolve();
      expect(root.querySelector("#home-rarity-strip"), action.label).toBeNull();
      disposeSecond();
    }
  });

  it("suppresses the inline strip for returning players with prior gameplay history", async () => {
    const returningStates: Array<[string, string]> = [
      [getSoloCareerStatsStorageKey("IL"), '{"version":1,"gamesPlayed":1}'],
      [getDailyChallengeStorageKey("US"), '{"version":1,"currentStreak":1}'],
      [PLAYER_PROFILE_STORAGE_KEY, '{"version":1,"nickname":"Dana"}'],
      [HOST_SESSION_STORAGE_KEY, '{"roomCode":"ABCDE"}'],
    ];

    for (const [key, value] of returningStates) {
      localStorage.clear();
      localStorage.setItem(key, value);
      const dispose = mountNamesisApp(root);
      await Promise.resolve();
      expect(root.querySelector("#home-rarity-strip")).toBeNull();
      expect(root.querySelector("dialog#modal-how-to-play")).toBeNull();
      expect(localStorage.getItem(HOW_TO_PLAY_SEEN_STORAGE_KEY)).toBeNull();
      dispose();
    }
  });

  it("suppresses the inline strip when localStorage is unavailable or blocked in private browsing", async () => {
    const origDesc = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Storage blocked", "SecurityError");
      },
    });
    try {
      const dispose = mountNamesisApp(root);
      await Promise.resolve();
      expect(root.querySelector("#home-rarity-strip")).toBeNull();
      expect(root.querySelector("dialog#modal-how-to-play")).toBeNull();
      dispose();
    } finally {
      if (origDesc) {
        Object.defineProperty(window, "localStorage", origDesc);
      }
    }
  });

  it("suppresses the inline strip when arriving via ?room=, ?daily=, ?preset=, ?solo=, or ?mode= deep links", async () => {
    const deepLinks = [
      "/?room=ABCDE",
      "/?daily=2026-06-15&c=IL",
      "/?preset=1&c=IL",
      "/?solo=1&c=IL",
      "/?mode=solo",
    ];

    for (const url of deepLinks) {
      localStorage.clear();
      window.history.replaceState({}, "", url);
      const dispose = mountNamesisApp(root);
      await Promise.resolve();
      expect(root.querySelector("#home-rarity-strip"), url).toBeNull();
      expect(root.querySelector("dialog#modal-how-to-play"), url).toBeNull();
      expect(localStorage.getItem(HOW_TO_PLAY_SEEN_STORAGE_KEY), url).toBeNull();
      dispose();
    }
  });

  it("updates the inline strip cleanly in place across all 8 countries and UI locale switches", async () => {
    const expectedUnits: Record<GameCountry, { he: string; en: string }> = {
      IL: { he: "אנשים", en: "people" },
      US: { he: "אנשים", en: "people" },
      GB: { he: "לידות", en: "births" },
      FR: { he: "לידות", en: "births" },
      CA: { he: "לידות", en: "births" },
      IE: { he: "לידות", en: "births" },
      CH: { he: "תושבים", en: "residents" },
      AT: { he: "לידות", en: "births" },
    };

    // 1. Verify all 8 supported countries render their exact rarity examples, units, dir & lang
    for (const locale of ["he", "en"] as const) {
      await setLocale(locale, { persist: false });
      for (const country of GAME_COUNTRIES) {
        const view = createHomeScreen(
          {
            initialRoomCode: "",
            initialNickname: "",
            isDeepLinked: false,
            isJoining: false,
            errorMessage: "",
            selectedCountry: country,
            showRarityStrip: true,
          },
          {
            onSoloQuickPlay: vi.fn(),
            onCreateHostRoom: vi.fn(),
            onJoinRoom: vi.fn(),
            onClearDeepLink: vi.fn(),
          },
        );
        let strip: HTMLElement | null = null;
        await vi.waitFor(() => {
          strip = view.element.querySelector<HTMLElement>("#home-rarity-strip");
          expect(strip, `${country}:${locale}`).not.toBeNull();
        });
        const rarityMeta = getCountryRarityExamples(country);
        const expectedUnit = expectedUnits[country][locale];
        const names = [...strip!.querySelectorAll<HTMLElement>("[data-rarity-example-name]")];
        const counts = [...strip!.querySelectorAll<HTMLElement>("[data-rarity-example-count]")];
        const subtitleText = strip!.querySelector("#home-rarity-strip-subtitle")?.textContent ?? "";

        expect(
          names.map((el) => el.textContent),
          `${country}:${locale}`,
        ).toEqual(rarityMeta.rarityExamples.map((e) => e.name));
        expect(
          names.every((el) => el.getAttribute("dir") === rarityMeta.inputDir),
          `${country}:${locale}`,
        ).toBe(true);
        expect(
          names.every((el) => el.getAttribute("lang") === rarityMeta.inputLang),
          `${country}:${locale}`,
        ).toBe(true);
        expect(subtitleText, `${country}:${locale}`).toContain(expectedUnit);
        if (locale === "he") {
          expect(subtitleText, `${country}:${locale}`).toContain("ב-0");
        }
        expect(counts, `${country}:${locale}`).toHaveLength(3);
        expect(
          counts.every((el) => (el.textContent ?? "").endsWith(` ${expectedUnit}`)),
          `${country}:${locale}`,
        ).toBe(true);
        view.dispose?.();
      }
    }

    // 2. Verify setCountry updates both #home-rarity-strip-subtitle and example counts in place
    for (const locale of ["en", "he"] as const) {
      await setLocale(locale, { persist: false });
      const stripView = createHomeRarityStrip({
        country: "IL",
        getFocusFallbacks: () => [],
        onDismiss: vi.fn(),
        onOpenHowToPlay: vi.fn(),
      });
      for (const nextCountry of ["GB", "CH", "CA", "US", "IL"] as const) {
        stripView.setCountry(nextCountry);
        const expectedUnit = expectedUnits[nextCountry][locale];
        const subtitleText =
          stripView.element.querySelector("#home-rarity-strip-subtitle")?.textContent ?? "";
        const counts = [
          ...stripView.element.querySelectorAll<HTMLElement>("[data-rarity-example-count]"),
        ];
        expect(stripView.element.dataset.country).toBe(nextCountry);
        expect(subtitleText, `switch:${nextCountry}:${locale}`).toContain(expectedUnit);
        expect(
          counts.every((el) => (el.textContent ?? "").endsWith(` ${expectedUnit}`)),
          `switch:${nextCountry}:${locale}`,
        ).toBe(true);
      }
    }

    // 3. Verify live UI locale switching on mounted app updates the inline strip in place
    await setLocale("he", { persist: false });
    const dispose = mountNamesisApp(root);
    await vi.waitFor(() => {
      const heStrip = root.querySelector<HTMLElement>("#home-rarity-strip");
      expect(heStrip?.textContent).toContain("איך עובדת הנדירות");
      expect(heStrip?.textContent).toContain("נפוץ מדי");
      expect(heStrip?.querySelector("#home-rarity-strip-subtitle")?.textContent).toContain("אנשים");
    });

    await setLocale("en", { persist: false });
    await vi.waitFor(() => {
      const enStrip = root.querySelector<HTMLElement>("#home-rarity-strip");
      expect(enStrip?.textContent).toContain("How rarity works");
      expect(enStrip?.textContent).toContain("Too common");
      expect(enStrip?.textContent).toContain("Ultra-rare bonus +20");
      expect(enStrip?.querySelector("#home-rarity-strip-subtitle")?.textContent).toContain(
        "people",
      );
    });
    expect(root.querySelector("dialog#modal-how-to-play")).toBeNull();
    dispose();
  });

  it("opens #modal-how-to-play from the strip Full rules button and preserves manual error toast on chunk failure", async () => {
    const dispose = mountNamesisApp(root);
    await vi.waitFor(() => {
      expect(root.querySelector("#btn-rarity-strip-rules")).not.toBeNull();
    });

    // Strip Full rules button opens #modal-how-to-play
    root.querySelector<HTMLButtonElement>("#btn-rarity-strip-rules")!.click();
    await vi.waitFor(() => {
      expect(root.querySelector("dialog#modal-how-to-play")).not.toBeNull();
    });
    root.querySelector<HTMLButtonElement>("dialog#modal-how-to-play button")?.click();
    expect(root.querySelector("dialog#modal-how-to-play")).toBeNull();

    // Manual header #btn-how-to-play click still shows localized error toast on chunk-load failure
    const savedMod = howToPlayModalLoader.get();
    howToPlayModalLoader.reset();
    const loadSpy = vi
      .spyOn(howToPlayModalLoader, "load")
      .mockRejectedValueOnce(new Error("Manual chunk failure"));

    try {
      root.querySelector<HTMLButtonElement>("#btn-how-to-play")!.click();
      await vi.waitFor(() => {
        expect(loadSpy).toHaveBeenCalledTimes(1);
      });
      await vi.waitFor(() => {
        expect(root.querySelector("#toast-banner")?.textContent ?? "").toContain(t("nav.helpErr"));
      });
    } finally {
      if (savedMod) {
        howToPlayModalLoader.register(savedMod);
      }
      dispose();
    }
  });
});
