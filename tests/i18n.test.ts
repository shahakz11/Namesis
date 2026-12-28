import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine";
import {
  applyDocumentLocale,
  getLocale,
  getLocaleDir,
  getNumberLocale,
  initI18n,
  isEnglishCatalogLoaded,
  resetI18nForTests,
  resolveInitialLocale,
  setLocale,
  subscribeLocale,
  t,
  type UiLocale,
} from "@/i18n";
import { enCatalog } from "@/i18n/en";
import { heCatalog } from "@/i18n/he";
import { initAppBootstrap, renderStartupRecoveryCard, showRuntimeRecoveryBanner } from "@/main";
import { clearUiLanguage, loadUiLanguage, saveUiLanguage, UI_LANG_STORAGE_KEY } from "@/network";
import { formatDocumentTitle, mountNamesisApp } from "@/ui/app";
import { formatCount, formatHebrewCount, formatNumber } from "@/ui/dom";
import { createHomeScreen } from "@/ui/screens/home";
import { createLobbyScreen } from "@/ui/screens/lobby";

describe("i18n core module", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetI18nForTests({ clearCatalogCache: true });
  });

  afterEach(() => {
    window.localStorage.clear();
    resetI18nForTests();
  });

  it("maintains 100% key parity between heCatalog and enCatalog with non-empty strings", () => {
    const heKeys = Object.keys(heCatalog).sort();
    const enKeys = Object.keys(enCatalog).sort();
    expect(enKeys).toEqual(heKeys);
    for (const key of heKeys) {
      expect(heCatalog[key as keyof typeof heCatalog].trim().length).toBeGreaterThan(0);
      expect(enCatalog[key as keyof typeof enCatalog].trim().length).toBeGreaterThan(0);
    }
  });

  it("lazily loads English catalog only when switching to en and interpolates params", async () => {
    expect(getLocale()).toBe("he");
    expect(isEnglishCatalogLoaded()).toBe(false);
    expect(t("title.roundOf", { round: 2, roundsCount: 5 })).toBe("סיבוב 2 מתוך 5");

    await setLocale("en");
    expect(isEnglishCatalogLoaded()).toBe(true);
    expect(getLocale()).toBe("en");
    expect(getLocaleDir()).toBe("ltr");
    expect(getNumberLocale()).toBe("en-US");
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dir).toBe("ltr");
    expect(t("title.roundOf", { round: 2, roundsCount: 5 })).toBe("Round 2 of 5");

    await setLocale("he");
    expect(getLocale()).toBe("he");
    expect(getLocaleDir()).toBe("rtl");
    expect(getNumberLocale()).toBe("he-IL");
    expect(document.documentElement.lang).toBe("he");
    expect(document.documentElement.dir).toBe("rtl");
  });

  it("notifies subscribers on locale change and respects unsubscribe", async () => {
    const seen: UiLocale[] = [];
    const unsubscribe = subscribeLocale((locale) => {
      seen.push(locale);
    });

    await setLocale("en");
    await setLocale("en"); // No-op when unchanged
    await setLocale("he");
    unsubscribe();
    await setLocale("en");

    expect(seen).toEqual(["en", "he"]);
  });

  it("resolves initial locale with priority: saved preference > browser language > he default", () => {
    expect(resolveInitialLocale({ saved: "en", browserLanguages: ["he-IL"] })).toBe("en");
    expect(resolveInitialLocale({ saved: "he", browserLanguages: ["en-US"] })).toBe("he");
    expect(resolveInitialLocale({ saved: null, browserLanguages: ["en-US", "he-IL"] })).toBe("en");
    expect(resolveInitialLocale({ saved: null, browserLanguages: ["he-IL", "en-US"] })).toBe("he");
    expect(resolveInitialLocale({ saved: null, browserLanguages: ["iw"] })).toBe("he");
    expect(resolveInitialLocale({ saved: null, browserLanguages: ["fr-FR"] })).toBe("he");
    expect(resolveInitialLocale({ saved: null, browserLanguages: [] })).toBe("he");
  });

  it("persists UI language safely in namesis_ui_lang_v1 and guards against storage errors", () => {
    expect(UI_LANG_STORAGE_KEY).toBe("namesis_ui_lang_v1");
    expect(loadUiLanguage()).toBeNull();

    expect(saveUiLanguage("en")).toBe(true);
    expect(window.localStorage.getItem(UI_LANG_STORAGE_KEY)).toBe("en");
    expect(loadUiLanguage()).toBe("en");

    window.localStorage.setItem(UI_LANG_STORAGE_KEY, "fr");
    expect(loadUiLanguage()).toBeNull();

    clearUiLanguage();
    expect(window.localStorage.getItem(UI_LANG_STORAGE_KEY)).toBeNull();

    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    try {
      expect(loadUiLanguage()).toBeNull();
      expect(saveUiLanguage("en")).toBe(false);
    } finally {
      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
    }
  });
});

describe("locale-aware number and count formatting", () => {
  afterEach(() => {
    resetI18nForTests();
  });

  it("formats integers in both he-IL and en-US locales via formatNumber", async () => {
    expect(formatNumber(19734, "he")).toBe((19734).toLocaleString("he-IL"));
    expect(formatNumber(105957, "en")).toBe((105957).toLocaleString("en-US"));
    expect(formatNumber(Number.NaN, "en")).toBe("0");

    await setLocale("en");
    expect(formatNumber(12345)).toBe((12345).toLocaleString("en-US"));
  });

  it("formats singular and plural counts accurately in both he and en via formatCount", async () => {
    expect(formatCount(1, "שחקן אחד", "שחקנים", "he")).toBe("שחקן אחד");
    expect(formatCount(0, "שחקן אחד", "שחקנים", "he")).toBe("0 שחקנים");
    expect(formatCount(2, "שחקן אחד", "שחקנים", "he")).toBe("2 שחקנים");
    expect(formatCount(1000, "שחקן אחד", "שחקנים", "he")).toBe("1,000 שחקנים");

    expect(formatCount(1, "1 player", "players", "en")).toBe("1 player");
    expect(formatCount(0, "1 player", "players", "en")).toBe("0 players");
    expect(formatCount(2, "1 player", "players", "en")).toBe("2 players");
    expect(formatCount(1000, "1 player", "players", "en")).toBe("1,000 players");
    expect(formatCount(Number.NaN, "1 win", "wins", "en")).toBe("0 wins");

    // Backwards-compatible Hebrew helper
    expect(formatHebrewCount(1, "בוט אחד", "בוטים")).toBe("בוט אחד");
    expect(formatHebrewCount(3, "בוט אחד", "בוטים")).toBe("3 בוטים");
  });

  it("formats localized document titles in both he and en", async () => {
    expect(formatDocumentTitle({ screen: "home" })).toBe(
      "Namesis — משחק השמות הנדירים | משחק מסיבות בזמן אמת",
    );
    expect(formatDocumentTitle({ screen: "room", phase: "lobby" })).toBe("לובי המשחק — Namesis");

    await setLocale("en");
    expect(formatDocumentTitle({ screen: "home" })).toBe(
      "Namesis — The Rare Names Party Game | Real-Time Multiplayer",
    );
    expect(formatDocumentTitle({ screen: "room", phase: "lobby" })).toBe("Game Lobby — Namesis");
    expect(formatDocumentTitle({ screen: "room", phase: "lobby", isSoloSession: true })).toBe(
      "Solo Game — Namesis",
    );
    expect(formatDocumentTitle({ screen: "room", phase: "input", round: 2, roundsCount: 5 })).toBe(
      "Round 2 of 5 — Namesis",
    );
  });
});

describe("top-bar switcher, persistence, and all 5 RTL/LTR edge cases", () => {
  let root: HTMLDivElement;
  let cleanup: (() => void) | null = null;

  beforeEach(() => {
    window.localStorage.clear();
    resetI18nForTests();
    root = document.createElement("div");
    root.id = "app";
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    document.body.replaceChildren();
    window.localStorage.clear();
    resetI18nForTests();
  });

  it("toggles lang, dir, document.title, and persists namesis_ui_lang_v1 independently of selectedHomeCountry", async () => {
    cleanup = mountNamesisApp(root);

    const switcher = root.querySelector<HTMLButtonElement>("#btn-lang-switcher");
    expect(switcher).not.toBeNull();
    expect(switcher?.getAttribute("aria-pressed")).toBe("false");
    expect(document.documentElement.lang).toBe("he");
    expect(document.documentElement.dir).toBe("rtl");

    // Click עב | EN switcher -> switches to English LTR without reload
    switcher?.click();
    await vi.waitFor(() => {
      expect(document.documentElement.lang).toBe("en");
      expect(document.documentElement.dir).toBe("ltr");
    });

    expect(window.localStorage.getItem(UI_LANG_STORAGE_KEY)).toBe("en");
    expect(switcher?.getAttribute("aria-pressed")).toBe("true");
    expect(document.title).toContain("The Rare Names Party Game");
    expect(root.querySelector("#btn-how-to-play")?.textContent).toContain("How to play?");
    expect(root.querySelector("#btn-solo-quick-play")?.textContent).toContain("Play Solo vs. Bots");

    // Changing Home country selector (IL <-> US) must NOT overwrite UI language
    const usBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-US");
    usBtn?.click();
    expect(window.localStorage.getItem(UI_LANG_STORAGE_KEY)).toBe("en");
    expect(getLocale()).toBe("en");

    // Switch back to Hebrew RTL while keeping US dataset independent
    switcher?.click();
    await vi.waitFor(() => {
      expect(document.documentElement.lang).toBe("he");
      expect(document.documentElement.dir).toBe("rtl");
    });
    expect(window.localStorage.getItem(UI_LANG_STORAGE_KEY)).toBe("he");

    // Changing country again keeps Hebrew UI
    root.querySelector<HTMLButtonElement>("#btn-home-country-IL")?.click();
    expect(window.localStorage.getItem(UI_LANG_STORAGE_KEY)).toBe("he");
    expect(getLocale()).toBe("he");
  });

  it("restores persisted English preference before mounting initial screen on reload", async () => {
    saveUiLanguage("en");
    resetI18nForTests({ clearCatalogCache: true });

    let dirAtMount = "";
    let langAtMount = "";
    let localeAtMount = "";
    const mountSpy = vi.fn((container: HTMLElement) => {
      dirAtMount = document.documentElement.dir;
      langAtMount = document.documentElement.lang;
      localeAtMount = getLocale();
      return mountNamesisApp(container);
    });

    cleanup = initAppBootstrap({ mount: mountSpy, reload: vi.fn() });

    await vi.waitFor(() => {
      expect(mountSpy).toHaveBeenCalledTimes(1);
    });

    expect(langAtMount).toBe("en");
    expect(dirAtMount).toBe("ltr");
    expect(localeAtMount).toBe("en");
    expect(root.querySelector("#btn-how-to-play")?.textContent).toContain("How to play?");
  });

  it("Edge Case 1: mirrors exit button ArrowRight icon in LTR mode", () => {
    cleanup = mountNamesisApp(root);
    const exitSvg = root.querySelector<SVGSVGElement>("#btn-exit-room svg");
    expect(exitSvg).not.toBeNull();
    expect(exitSvg?.getAttribute("class")).toContain("ltr:scale-x-[-1]");
  });

  it("Edge Case 2: mirrors solo lobby party-switch ChevronLeft icon in LTR mode", async () => {
    await setLocale("en");
    const room = createRoomState("ABCDE", { hostPlays: true });
    const lobby = createLobbyScreen(
      room,
      "host",
      "host-1",
      "ready",
      "https://namesis.app",
      "Host",
      {
        onUpdateSettings: vi.fn(),
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
        onSwitchToParty: vi.fn(),
      },
      { soloMode: true },
    );

    const switchBtn = lobby.element.querySelector<HTMLButtonElement>("#btn-switch-to-party");
    expect(switchBtn).not.toBeNull();
    const svgs = switchBtn?.querySelectorAll("svg") ?? [];
    const chevronSvg = svgs[svgs.length - 1];
    expect(chevronSvg?.getAttribute("class")).toContain("ltr:scale-x-[-1]");
    lobby.dispose?.();
  });

  it("Edge Case 3: uses text-start and active locale lang/dir on #inp-guest-nick in RTL and LTR", async () => {
    for (const locale of ["he", "en"] as const) {
      await setLocale(locale);
      const room = createRoomState("ABCDE", { hostPlays: false });
      room.players["guest-1"] = {
        id: "guest-1",
        nickname: "Dana",
        isHost: false,
        isBot: false,
        connected: true,
        score: 0,
        joinedMidRound: false,
        streak: 0,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      };
      const lobby = createLobbyScreen(
        room,
        "player",
        "guest-1",
        "ready",
        "https://namesis.app",
        "Dana",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onUpdateNickname: vi.fn(),
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
        },
      );
      root.replaceChildren(lobby.element);

      const editBtn = lobby.element.querySelector<HTMLButtonElement>("#btn-edit-guest-nickname");
      expect(editBtn).not.toBeNull();
      editBtn?.click();

      const guestInput = lobby.element.querySelector<HTMLInputElement>("#inp-guest-nick");
      expect(guestInput).not.toBeNull();
      expect(guestInput?.className).toContain("text-start");
      expect(guestInput?.className).not.toContain("text-right");
      expect(guestInput?.getAttribute("lang")).toBe(locale);
      expect(guestInput?.getAttribute("dir")).toBe(locale === "en" ? "ltr" : "rtl");
      lobby.dispose?.();
    }
  });

  it("Edge Case 4: syncRoomInputDir inherits active UI dir when empty and uses ltr when non-empty", async () => {
    const callbacks = {
      onSoloQuickPlay: vi.fn(),
      onCreateHostRoom: vi.fn(),
      onJoinRoom: vi.fn(),
      onClearDeepLink: vi.fn(),
    };

    // Hebrew RTL
    await setLocale("he");
    const homeHe = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
      },
      callbacks,
    );
    const roomInputHe = homeHe.element.querySelector<HTMLInputElement>("#inp-room");
    expect(roomInputHe?.dir).toBe("rtl");
    if (roomInputHe) {
      roomInputHe.value = "K7P2M";
      roomInputHe.dispatchEvent(new Event("input", { bubbles: true }));
      expect(roomInputHe.dir).toBe("ltr");
      roomInputHe.value = "";
      roomInputHe.dispatchEvent(new Event("input", { bubbles: true }));
      expect(roomInputHe.dir).toBe("rtl");
    }
    homeHe.dispose?.();

    // English LTR
    await setLocale("en");
    const homeEn = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
      },
      callbacks,
    );
    const roomInputEn = homeEn.element.querySelector<HTMLInputElement>("#inp-room");
    expect(roomInputEn?.dir).toBe("ltr");
    if (roomInputEn) {
      roomInputEn.value = "K7P2M";
      roomInputEn.dispatchEvent(new Event("input", { bubbles: true }));
      expect(roomInputEn.dir).toBe("ltr");
      roomInputEn.value = "";
      roomInputEn.dispatchEvent(new Event("input", { bubbles: true }));
      expect(roomInputEn.dir).toBe("ltr");
    }
    homeEn.dispose?.();
  });

  it("Edge Case 5: binds lang dynamically on #inp-nick & #inp-host-nick and dir dynamically on recovery banners", async () => {
    for (const locale of ["he", "en"] as const) {
      await setLocale(locale);
      const expectedDir = locale === "en" ? "ltr" : "rtl";

      const home = createHomeScreen(
        {
          initialRoomCode: "",
          initialNickname: "",
          isDeepLinked: false,
          isJoining: false,
          errorMessage: "",
        },
        {
          onSoloQuickPlay: vi.fn(),
          onCreateHostRoom: vi.fn(),
          onJoinRoom: vi.fn(),
          onClearDeepLink: vi.fn(),
        },
      );
      expect(home.element.querySelector("#inp-nick")?.getAttribute("lang")).toBe(locale);
      home.dispose?.();

      const room = createRoomState("ABCDE", { hostPlays: true });
      const lobby = createLobbyScreen(
        room,
        "host",
        "host-1",
        "ready",
        "https://namesis.app",
        "Host",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
        },
      );
      expect(lobby.element.querySelector("#inp-host-nick")?.getAttribute("lang")).toBe(locale);
      lobby.dispose?.();

      const startupCard = renderStartupRecoveryCard(root, vi.fn());
      expect(startupCard.getAttribute("dir")).toBe(expectedDir);

      const runtimeBanner = showRuntimeRecoveryBanner(vi.fn());
      expect(runtimeBanner.getAttribute("dir")).toBe(expectedDir);
      runtimeBanner.remove();
    }

    // Verify index.html browser compatibility banner uses logical text-align:start and dynamic dir syncing
    const indexHtml = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    const bannerMatch = indexHtml.match(/<div\s+id="namesis-browser-banner"[\s\S]*?>/);
    expect(bannerMatch).not.toBeNull();
    expect(bannerMatch?.[0]).not.toContain("direction:rtl");
    expect(bannerMatch?.[0]).not.toContain("text-align:right");
    expect(bannerMatch?.[0]).toContain("text-align:start");

    const browserBanner = document.createElement("div");
    browserBanner.id = "namesis-browser-banner";
    browserBanner.setAttribute("dir", "rtl");
    document.body.appendChild(browserBanner);
    applyDocumentLocale("en");
    expect(browserBanner.getAttribute("dir")).toBe("ltr");
    applyDocumentLocale("he");
    expect(browserBanner.getAttribute("dir")).toBe("rtl");
    browserBanner.remove();
  });

  it("initI18n applies document metadata immediately", async () => {
    const locale = await initI18n({ saved: "en" });
    expect(locale).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dir).toBe("ltr");

    applyDocumentLocale("he");
    expect(document.documentElement.lang).toBe("he");
    expect(document.documentElement.dir).toBe("rtl");
  });
});
