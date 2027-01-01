import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCountryMeta } from "@/data/countryMeta";
import { getConstraintById, validateLiveInput } from "@/engine/constraints";
import { getDailyDateKey, getDailyPuzzleNumber } from "@/engine/dailyDate";
import { createRoomState } from "@/engine/room";
import {
  applyDocumentLocale,
  formatLocalizedList,
  getLocale,
  getLocaleDir,
  getNumberLocale,
  hasTranslationKey,
  isDeferredEnglishCatalogLoaded,
  isDeferredHebrewCatalogLoaded,
  isEnglishCatalogLoaded,
  registerHeCatalog,
  resetI18nForTests,
  resolveInitialLocale,
  setLocale,
  subscribeLocale,
  t,
  tLocale,
  type UiLocale,
} from "@/i18n";
import { deferredEnCatalog } from "@/i18n/deferredEn";
import { deferredHeCatalog } from "@/i18n/deferredHe";
import { enCatalog } from "@/i18n/en";
import { heCatalog } from "@/i18n/he";
import { initAppBootstrap, renderStartupRecoveryCard, showRuntimeRecoveryBanner } from "@/main";
import { recordDailyChallengeResult, recordSoloGameResult } from "@/network/matchRecorder";
import { UI_LANG_STORAGE_KEY } from "@/network/protocol";
import { loadUiLanguage, saveUiLanguage } from "@/network/storage/preferences";
import { extractCountryHintFromUrl, extractLocaleFromUrl } from "@/network/url";
import { formatDocumentTitle, mountNamesisApp } from "@/ui/app";
import * as avatarPickerModule from "@/ui/components/avatarPicker";
import * as dailyChallengeBannerModule from "@/ui/components/dailyChallengeBanner";
import * as soloCareerStripModule from "@/ui/components/soloCareerStrip";
import { formatCount, formatNumber } from "@/ui/dom";
import { registerLoadedDeferredModules } from "@/ui/lazyModules";
import {
  avatarPickerLoader,
  dailyChallengeBannerLoader,
  soloCareerStripLoader,
} from "@/ui/loaders/componentLoaders";
import { createHomeScreen } from "@/ui/screens/home";
import { createLobbyScreen, getLobbyModePresets } from "@/ui/screens/lobby";
import { createPodiumScreen } from "@/ui/screens/podium";
import { localizeWireError } from "@/ui/session/errorMessages";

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

    window.localStorage.removeItem(UI_LANG_STORAGE_KEY);
    expect(loadUiLanguage()).toBeNull();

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
    expect(switcher?.getAttribute("aria-pressed")).toBeNull();
    expect(switcher?.dataset.uiLocale).toBe("he");
    expect(document.documentElement.lang).toBe("he");
    expect(document.documentElement.dir).toBe("rtl");

    // Click עב | EN switcher -> switches to English LTR without reload
    switcher?.click();
    await vi.waitFor(() => {
      expect(document.documentElement.lang).toBe("en");
      expect(document.documentElement.dir).toBe("ltr");
    });

    expect(window.localStorage.getItem(UI_LANG_STORAGE_KEY)).toBe("en");
    expect(switcher?.getAttribute("aria-pressed")).toBeNull();
    expect(switcher?.dataset.uiLocale).toBe("en");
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
});

describe("screens, modals, and country metadata i18n migration", () => {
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

  it("maintains 100% key parity between deferredHeCatalog and deferredEnCatalog with zero overlap with heCatalog", () => {
    const coreKeys = new Set(Object.keys(heCatalog));
    const deferredHeKeys = Object.keys(deferredHeCatalog).sort();
    const deferredEnKeys = Object.keys(deferredEnCatalog).sort();
    expect(deferredEnKeys).toEqual(deferredHeKeys);
    for (const key of deferredHeKeys) {
      expect(coreKeys.has(key)).toBe(false);
      expect(
        deferredHeCatalog[key as keyof typeof deferredHeCatalog].trim().length,
      ).toBeGreaterThan(0);
      expect(
        deferredEnCatalog[key as keyof typeof deferredEnCatalog].trim().length,
      ).toBeGreaterThan(0);
    }
  });

  it("ensures every deferred catalog key is referenced in src/ outside src/i18n/", () => {
    const srcRoot = resolve(process.cwd(), "src");
    const i18nRoot = resolve(srcRoot, "i18n");
    const walkTsFiles = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (fullPath === i18nRoot) continue;
          files.push(...walkTsFiles(fullPath));
        } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
          files.push(fullPath);
        }
      }
      return files;
    };

    // Dynamic t(...) template lookups that construct keys at runtime:
    // - "wj." in src/ui/app.ts (`wj.${code}`)
    // - "we." in src/ui/app.ts (`we.${code}`)
    // - "ae" in src/ui/components/avatarBadge.ts (`${EMOJI_KEY_PREFIX}${idx}`)
    // - slug-derived insights attribution keys in src/data/countryDatasetManifest.ts (`i<Slug>S`, `i<Slug>N`, `iSh<Slug>`, `iT<Slug>`)
    const dynamicKeyPrefixes = ["wj.", "we.", "ae"] as const;
    const derivedInsightsKeyPattern = /^i(?:[A-Z][a-z][SN]|(?:Sh|T)[A-Z][a-z])$/;
    const isDynamicallyLookedUp = (key: string): boolean =>
      dynamicKeyPrefixes.some((prefix) => key.startsWith(prefix)) ||
      derivedInsightsKeyPattern.test(key);

    const sourceCorpus = walkTsFiles(srcRoot)
      .map((filePath) => readFileSync(filePath, "utf8"))
      .join("\n");

    const unreferencedKeys = Object.keys(deferredHeCatalog).filter(
      (key) =>
        !isDynamicallyLookedUp(key) &&
        !sourceCorpus.includes(`"${key}"`) &&
        !sourceCorpus.includes(`'${key}'`),
    );

    expect(unreferencedKeys).toEqual([]);
  });

  it("satisfies WCAG 2.2 SC 2.5.3 (Label in Name, Technique G208) for paired visible labels and aria-labels in Hebrew and English catalogs", () => {
    const normalizeAccessibleText = (value: string): string =>
      value.trim().replace(/\s+/g, " ").toLowerCase();

    type CatalogKey = keyof typeof heCatalog | keyof typeof deferredHeCatalog;
    const catalogs: Array<{ locale: UiLocale; strings: Record<CatalogKey, string> }> = [
      { locale: "he", strings: { ...heCatalog, ...deferredHeCatalog } },
      { locale: "en", strings: { ...enCatalog, ...deferredEnCatalog } },
    ];

    const labelPairs: ReadonlyArray<{ visibleKey: CatalogKey; ariaKey: CatalogKey }> = [
      { visibleKey: "nav.exit", ariaKey: "nav.exitRoomAria" },
      { visibleKey: "nav.exit", ariaKey: "nav.exitGameAria" },
      { visibleKey: "input.extend15s", ariaKey: "input.extend15sAria" },
      { visibleKey: "iRet", ariaKey: "iRetA" },
      { visibleKey: "pwa.updateAction", ariaKey: "pwa.updateActionAria" },
      { visibleKey: "pwa.podiumDismissBtn", ariaKey: "pwa.podiumDismissAria" },
      { visibleKey: "nav.locked", ariaKey: "nav.lockedAria" },
      { visibleKey: "nav.open", ariaKey: "nav.openAria" },
      { visibleKey: "vCp", ariaKey: "vCpA" },
      { visibleKey: "lobby.makeHost", ariaKey: "lobby.makeHostAria" },
      { visibleKey: "lobby.transferConfirmBtn", ariaKey: "lobby.transferConfirmAria" },
      { visibleKey: "lobby.transferCancelBtn", ariaKey: "lobby.transferCancelAria" },
    ];

    for (const { locale, strings } of catalogs) {
      for (const { visibleKey, ariaKey } of labelPairs) {
        const visibleText = normalizeAccessibleText(strings[visibleKey]);
        const ariaLabel = normalizeAccessibleText(strings[ariaKey]);
        expect(visibleText.length, `${locale}:${visibleKey} should be non-empty`).toBeGreaterThan(
          0,
        );
        expect(
          ariaLabel.startsWith(visibleText),
          `${locale}:${ariaKey} ("${strings[ariaKey]}") must start with visible label ${visibleKey} ("${strings[visibleKey]}")`,
        ).toBe(true);
      }
    }
  });

  it("resolves getCountryMeta(country, lang) across all four (IL|US) x (he|en) combinations while keeping inputDir/inputLang bound to country", async () => {
    await setLocale("en");

    const ilHe = getCountryMeta("IL", "he");
    expect(ilHe.shortLabel).toBe("ישראל");
    expect(ilHe.inputDir).toBe("rtl");
    expect(ilHe.inputLang).toBe("he");
    expect(ilHe.formatHomeBadge(19734)).toContain("למ״ס");
    expect(ilHe.formatPeopleInCountry("12")).toContain("בישראל");
    expect(ilHe.howToPlay.exampleHeading).toContain("למ״ס");

    const ilEn = getCountryMeta("IL", "en");
    expect(ilEn.shortLabel).toBe("Israel");
    expect(ilEn.inputDir).toBe("rtl");
    expect(ilEn.inputLang).toBe("he");
    expect(ilEn.formatHomeBadge(19734)).toContain("Israeli CBS");
    expect(ilEn.formatPeopleInCountry("12")).toBe("12 people in Israel");
    expect(ilEn.howToPlay.exampleHeading).toContain("Israeli dataset (CBS)");
    expect(ilEn.howToPlay.examples[0]?.name).toBe("דוד");
    expect(ilEn.howToPlay.examples[0]?.badge).toContain("Too common");

    const usHe = getCountryMeta("US", "he");
    expect(usHe.shortLabel).toBe("ארה״ב");
    expect(usHe.inputDir).toBe("ltr");
    expect(usHe.inputLang).toBe("en");
    expect(usHe.formatHomeBadge(105957)).toContain("SSA");
    expect(usHe.formatPeopleInCountry("12")).toContain("בארה״ב");
    expect(usHe.howToPlay.exampleHeading).toContain("SSA");

    const usEn = getCountryMeta("US", "en");
    expect(usEn.shortLabel).toBe("USA");
    expect(usEn.inputDir).toBe("ltr");
    expect(usEn.inputLang).toBe("en");
    expect(usEn.formatHomeBadge(105957)).toContain("US SSA Names Dataset");
    expect(usEn.formatPeopleInCountry("12")).toBe("12 people in the US");
    expect(usEn.howToPlay.exampleHeading).toContain("US dataset (SSA)");
    expect(usEn.howToPlay.examples[0]?.name).toBe("James");
    expect(usEn.howToPlay.examples[0]?.badge).toContain("Too common");
  });

  it("resolves getLobbyModePresets(country, lang) across all four (IL|US) x (he|en) combinations", async () => {
    await setLocale("en");

    const ilHe = getLobbyModePresets("IL", "he");
    expect(ilHe.classic.label).toBe("קלאסי");
    expect(ilHe.classic.preview).toContain("אות פתיחה");

    const ilEn = getLobbyModePresets("IL", "en");
    expect(ilEn.classic.label).toBe("Classic");
    expect(ilEn.classic.preview).toContain("starting letter");
    expect(ilEn.classic.preview).not.toMatch(/[\u0590-\u05FF]/);

    const usHe = getLobbyModePresets("US", "he");
    expect(usHe.classic.label).toBe("קלאסי");
    expect(usHe.classic.preview).toContain("A, J, M");
    expect(usHe.spicy.preview).toContain("Q/X/Z");

    const usEn = getLobbyModePresets("US", "en");
    expect(usEn.classic.label).toBe("Classic");
    expect(usEn.classic.preview).toContain("A, J, M");
    expect(usEn.classic.preview).not.toMatch(/[\u0590-\u05FF]/);
    expect(usEn.spicy.preview).toContain("Q/X/Z");
    expect(usEn.spicy.preview).not.toMatch(/[\u0590-\u05FF]/);
  });

  it("formats localized lists accurately in Hebrew and English", async () => {
    expect(formatLocalizedList(["אבי"], "he")).toBe("אבי");
    expect(formatLocalizedList(["אבי", "דנה"], "he")).toBe("אבי ו-דנה");
    expect(formatLocalizedList(["אבי", "דנה", "יוסי"], "he")).toBe("אבי, דנה ו-יוסי");

    await setLocale("en");
    expect(formatLocalizedList(["Alice"], "en")).toBe("Alice");
    expect(formatLocalizedList(["Alice", "Bob"], "en")).toBe("Alice and Bob");
    expect(formatLocalizedList(["Alice", "Bob", "Carol"], "en")).toBe("Alice, Bob, and Carol");
  });

  it("preserves Home form drafts and re-renders an open How to Play modal on live language switch", async () => {
    cleanup = mountNamesisApp(root);

    const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick");
    expect(roomInput).not.toBeNull();
    expect(nickInput).not.toBeNull();
    if (roomInput) roomInput.value = "K7P2M";
    if (nickInput) nickInput.value = "Tester";

    // Open How to Play modal in Hebrew
    root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();
    await vi.waitFor(() => {
      expect(root.querySelector("#modal-how-to-play")).not.toBeNull();
    });
    expect(root.querySelector("#modal-how-to-play")?.textContent).toContain("איך משחקים");

    // Switch live to English
    await setLocale("en");

    // Open modal re-rendered in English without closing
    const modalAfter = root.querySelector("#modal-how-to-play");
    expect(modalAfter).not.toBeNull();
    expect(modalAfter?.textContent).toContain("How to Play Namesis");
    expect(modalAfter?.textContent).not.toContain("איך משחקים");

    // Home drafts preserved across re-render
    expect(root.querySelector<HTMLInputElement>("#inp-room")?.value).toBe("K7P2M");
    expect(root.querySelector<HTMLInputElement>("#inp-nick")?.value).toBe("Tester");
  });

  it("suppresses podium fanfare audio when suppressCelebration is true (locale re-render)", () => {
    const room = createRoomState("POD01", { country: "IL" });
    room.phase = "podium";
    room.round = 3;
    room.players = {
      p1: {
        id: "p1",
        nickname: "Alice",
        score: 250,
        isBot: false,
        isHost: true,
        connected: true,
        joinedMidRound: false,
        streak: 2,
        validRounds: 3,
        firstPlaceCount: 2,
        bestRarityCount: 12,
      },
    };
    const onPlayCue = vi.fn();
    const view = createPodiumScreen(
      room,
      "host",
      "p1",
      "https://namesis.app/",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue,
      },
      { suppressCelebration: true },
    );
    expect(onPlayCue).not.toHaveBeenCalledWith("podium_fanfare");
    view.dispose?.();
  });

  it("contains zero hardcoded Hebrew UI string literals across all nine migrated modules", () => {
    const targetFiles = [
      "src/ui/app.ts",
      "src/ui/modals.ts",
      "src/data/countryMeta.ts",
      "src/ui/screens/home.ts",
      "src/ui/screens/lobby.ts",
      "src/ui/screens/countdown.ts",
      "src/ui/screens/input.ts",
      "src/ui/screens/results.ts",
      "src/ui/screens/podium.ts",
    ];
    // Allowed IL example proper nouns in countryMeta.ts
    const allowedExamples = new Set(["דוד", "עתליה", "מתושלח"]);

    const violations: string[] = [];
    for (const relPath of targetFiles) {
      const content = readFileSync(resolve(process.cwd(), relPath), "utf8");
      // Strip block comments and line comments
      const withoutComments = content.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      const lines = withoutComments.split("\n");
      lines.forEach((line, idx) => {
        if (!/[\u0590-\u05FF]/.test(line)) return;
        const matches = line.match(/[\u0590-\u05FF]+/g) ?? [];
        const disallowed = matches.filter(
          (word) => !(relPath === "src/data/countryMeta.ts" && allowedExamples.has(word)),
        );
        if (disallowed.length > 0) {
          violations.push(`${relPath}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(violations).toEqual([]);
  });

  it("contains zero hardcoded Hebrew characters across src/ui/ and src/engine/ outside explicit catalog/matcher allowlist", () => {
    const repoRoot = process.cwd();
    const walkTsFiles = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          files.push(...walkTsFiles(fullPath));
        } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
          files.push(fullPath);
        }
      }
      return files;
    };

    // Pure-engine locale maps, Hebrew dataset/constraint matchers, and the single
    // Hebrew-locale-gated definite article prefix in nameInsightsCard.ts.
    const allowedFiles = new Set([
      "src/ui/components/nameInsights/nameInsightsCard.ts",
      "src/engine/calibration.ts",
      "src/engine/constraints/catalogIl.ts",
      "src/engine/constraints/catalogUs.ts",
      "src/engine/constraints/validation.ts",
      "src/engine/dailyDate.ts",
      "src/engine/dailyRarity.ts",
      "src/engine/database.ts",
      "src/engine/normalize.ts",
      "src/engine/room.ts",
      "src/ui/share/shareSummary.ts",
    ]);

    const violations: string[] = [];
    for (const scanRoot of ["src/ui", "src/engine"]) {
      for (const absPath of walkTsFiles(resolve(repoRoot, scanRoot))) {
        const relPath = relative(repoRoot, absPath).replace(/\\/g, "/");
        if (allowedFiles.has(relPath)) continue;
        const content = readFileSync(absPath, "utf8");
        const withoutComments = content
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/^\s*\/\/.*$/gm, "");
        withoutComments.split("\n").forEach((line, idx) => {
          if (/[\u0590-\u05FF]/.test(line)) {
            violations.push(`${relPath}:${idx + 1}: ${line.trim()}`);
          }
        });
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("Dynamic active UI locale resolution across app, screens, modals, and country metadata", () => {
  let root: HTMLDivElement;
  let cleanup: (() => void) | null = null;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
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
    window.sessionStorage.clear();
    vi.restoreAllMocks();
    resetI18nForTests();
  });

  it("localizes US and IL country metadata while keeping inputDir/inputLang bound to dataset script", async () => {
    await setLocale("en");

    const usEn = getCountryMeta("US", "en");
    expect(usEn.inputDir).toBe("ltr");
    expect(usEn.inputLang).toBe("en");
    expect(usEn.inputLabel).toBe("Type an English first name");
    expect(usEn.inputPlaceholder).toBe("Type an English first name...");
    expect(usEn.openConstraintDescription).toBe("Any valid US first name");

    const usHe = getCountryMeta("US", "he");
    expect(usHe.inputDir).toBe("ltr");
    expect(usHe.inputLang).toBe("en");
    expect(usHe.inputLabel).toBe("הקלידו שם פרטי באנגלית");
    expect(usHe.inputPlaceholder).toBe("הקלידו שם פרטי באנגלית...");
    expect(usHe.openConstraintDescription).toBe("כל שם פרטי אמריקאי תקף");

    const ilEn = getCountryMeta("IL", "en");
    expect(ilEn.inputDir).toBe("rtl");
    expect(ilEn.inputLang).toBe("he");
    expect(ilEn.inputLabel).toBe("Type a Hebrew first name");
    expect(ilEn.inputPlaceholder).toBe("Type a Hebrew first name...");
    expect(ilEn.openConstraintDescription).toBe("Any valid Israeli first name");

    const ilHe = getCountryMeta("IL", "he");
    expect(ilHe.inputDir).toBe("rtl");
    expect(ilHe.inputLang).toBe("he");
    expect(ilHe.inputLabel).toBe("הקלידו שם פרטי בעברית");
    expect(ilHe.inputPlaceholder).toBe("הקלידו שם פרטי בעברית...");
    expect(ilHe.openConstraintDescription).toBe("כל שם פרטי ישראלי תקף");
  });

  it("resolves cross-locale constraint definitions and live validation messages for IL and US", () => {
    const ilRuleEn = getConstraintById("starts_alef", "IL", "en");
    expect(ilRuleEn.label).toBe("Starts with Alef");
    expect(ilRuleEn.description).toMatch(/Hebrew/i);

    const usRuleHe = getConstraintById("starts_a", "US", "he");
    expect(usRuleHe.label).toBe("מתחיל באות A");
    expect(usRuleHe.description).toMatch(/A/);

    const ilValidationEn = validateLiveInput("David", "starts_alef", "IL", "en");
    expect(ilValidationEn.canSubmit).toBe(false);
    expect(ilValidationEn.message).toMatch(/Hebrew/i);
    expect(ilValidationEn.message).not.toMatch(/[\u0590-\u05FF]/);

    const usValidationHe = validateLiveInput("דוד", "starts_a", "US", "he");
    expect(usValidationHe.canSubmit).toBe(false);
    expect(usValidationHe.message).toMatch(/[\u0590-\u05FF]/);
  });

  it("uses active UI locale for Podium share summary and reset timezone span attributes across IL and US", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    Object.defineProperty(navigator, "share", {
      value: undefined,
      configurable: true,
    });

    await setLocale("en");

    for (const country of ["IL", "US"] as const) {
      writeText.mockClear();
      const room = createRoomState(`PD${country}1`, { country, roundsCount: 5 });
      room.phase = "podium";
      room.round = 5;
      room.players = {
        p1: {
          id: "p1",
          nickname: "Alice",
          score: 340,
          isBot: false,
          isHost: true,
          connected: true,
          joinedMidRound: false,
          streak: 3,
          validRounds: 4,
          firstPlaceCount: 2,
          bestRarityCount: 14,
        },
      };

      const view = createPodiumScreen(
        room,
        "host",
        "p1",
        "https://namesis.app/",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
        },
        {
          soloMode: true,
          suppressCelebration: true,
          dailyChallenge: {
            dateKey: "2026-12-28",
            puzzleNumber: 362,
            score: 340,
            streak: 4,
            bestStreak: 4,
            rounds: ["legendary", "very_rare", "rare", "miss", "legendary"],
          },
        },
      );
      root.replaceChildren(view.element);

      const expectedTz = country === "IL" ? "Israel Time (IST)" : "ET (US Eastern)";
      const tzSpan = Array.from(root.querySelectorAll<HTMLElement>('span[lang="en"]')).find(
        (node) => node.textContent === expectedTz,
      );
      expect(tzSpan).toBeDefined();
      expect(tzSpan?.getAttribute("dir")).toBe("ltr");

      root.querySelector<HTMLButtonElement>("#btn-daily-podium-share")?.click();
      await vi.waitFor(() => {
        expect(writeText).toHaveBeenCalledTimes(1);
      });
      const copied = String(writeText.mock.calls[0]?.[0] ?? "");
      expect(copied).toContain("pts");
      expect(copied).not.toContain("נק׳");
      view.dispose?.();
    }
  });

  it("passes live English UI locale into Daily Summary modal from mountNamesisApp without options.locale", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    Object.defineProperty(navigator, "share", {
      value: undefined,
      configurable: true,
    });

    await setLocale("en");
    const todayKey = getDailyDateKey(new Date(), "IL");
    const puzzleNumber = getDailyPuzzleNumber(todayKey);
    recordDailyChallengeResult(
      {
        dateKey: todayKey,
        puzzleNumber,
        score: 280,
        rank: 1,
        rounds: ["legendary", "rare", "very_rare", "miss", "rare"],
      },
      Date.now(),
      "IL",
    );

    cleanup = mountNamesisApp(root);

    const viewDailyBtn = root.querySelector<HTMLButtonElement>("#btn-daily-challenge");
    expect(viewDailyBtn).not.toBeNull();
    viewDailyBtn?.click();

    await vi.waitFor(() => {
      expect(root.querySelector("#daily-summary-modal")).not.toBeNull();
    });

    const modalEl = root.querySelector<HTMLElement>("#daily-summary-modal");
    expect(modalEl?.textContent).toContain("Israel Time (IST)");
    expect(modalEl?.textContent).not.toContain("שעון ישראל");

    root.querySelector<HTMLButtonElement>("#btn-daily-modal-share")?.click();
    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const copied = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(copied).toContain("pts");
    expect(copied).not.toContain("נק׳");
  });

  it("updates Custom Mode rule list dir and rule labels on live language switch across US and IL packs", async () => {
    cleanup = mountNamesisApp(root);

    // Start Solo in US dataset while UI is Hebrew
    root.querySelector<HTMLButtonElement>("#btn-home-country-US")?.click();
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();

    await vi.waitFor(() => {
      expect(root.querySelector("#btn-mode-custom")).not.toBeNull();
    });

    root.querySelector<HTMLButtonElement>("#btn-mode-custom")?.click();
    await vi.waitFor(() => {
      const ruleList = root.querySelector<HTMLElement>("#custom-rule-list-container");
      expect(ruleList).not.toBeNull();
      expect(ruleList?.getAttribute("dir")).toBe("rtl");
      expect(ruleList?.textContent).toContain("מתחיל באות A");
    });

    // Switch UI language live to English
    root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
    await vi.waitFor(() => {
      const ruleList = root.querySelector<HTMLElement>("#custom-rule-list-container");
      expect(ruleList?.getAttribute("dir")).toBe("ltr");
      expect(ruleList?.textContent).toContain("Starts with A");
    });

    // Switch dataset to IL while staying in English UI -> rule list stays LTR with English IL labels
    root.querySelector<HTMLButtonElement>("#btn-lobby-country-IL")?.click();
    await vi.waitFor(() => {
      const ruleList = root.querySelector<HTMLElement>("#custom-rule-list-container");
      expect(ruleList?.getAttribute("dir")).toBe("ltr");
      expect(ruleList?.textContent).toContain("Starts with Alef");
    });
  });

  it("preserves explicit options.locale override on mountNamesisApp without mutating global locale", async () => {
    expect(getLocale()).toBe("he");
    await setLocale("en");
    await setLocale("he");
    expect(getLocale()).toBe("he");

    cleanup = mountNamesisApp(root, { locale: "en" });
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();

    await vi.waitFor(() => {
      expect(root.querySelector("#btn-mode-custom")).not.toBeNull();
    });
    root.querySelector<HTMLButtonElement>("#btn-mode-custom")?.click();

    await vi.waitFor(() => {
      const ruleList = root.querySelector<HTMLElement>("#custom-rule-list-container");
      expect(ruleList?.getAttribute("dir")).toBe("ltr");
      expect(ruleList?.textContent).toContain("Starts with Alef");
    });
    expect(getLocale()).toBe("he");
  });

  it("loads only core en catalog at English Home boot and defers deferredEn until demanded", async () => {
    resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });
    try {
      await setLocale("en", { persist: false });

      expect(getLocale()).toBe("en");
      expect(isEnglishCatalogLoaded()).toBe(true);
      expect(isDeferredEnglishCatalogLoaded()).toBe(false);
      expect(t("nav.langTitle")).toBe(enCatalog["nav.langTitle"]);

      // formatOnlyInCountry uses its English fallback while deferredEn is unloaded
      expect(getCountryMeta("US", "en").formatOnlyInCountry("12")).toBe("only 12 in the US");
      expect(getCountryMeta("IL", "en").formatOnlyInCountry("5")).toBe("only 5 in Israel");

      // Deferred keys fall back cleanly without throwing
      expect(tLocale("en", "title.roundOf", { round: 2, roundsCount: 5 })).toBe("title.roundOf");

      // Opening a cached deferred modal in English awaits deferredEn before mounting
      cleanup = mountNamesisApp(root);
      root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();
      await vi.waitFor(() => {
        expect(root.querySelector("#modal-how-to-play")).not.toBeNull();
      });
      expect(isDeferredEnglishCatalogLoaded()).toBe(true);
      expect(root.querySelector("#modal-how-to-play")?.textContent).toContain(
        "How to Play Namesis",
      );
      expect(t("title.roundOf", { round: 2, roundsCount: 5 })).toBe("Round 2 of 5");
    } finally {
      registerHeCatalog(deferredHeCatalog);
    }
  });

  it("renders cold English Home deferred widgets with zero Hebrew fallback text when caches are cleared", async () => {
    const hebrewRe = /[\u0590-\u05FF]/;
    resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });
    dailyChallengeBannerLoader.reset();
    soloCareerStripLoader.reset();
    avatarPickerLoader.reset();
    try {
      recordSoloGameResult({
        score: 360,
        won: true,
        rarestName: { name: "Calliope", count: 6098 },
      });
      window.history.replaceState({}, "", "/?daily=2026-12-30&c=IL&target=390&by=Maya");
      await setLocale("en", { persist: false, includeDeferred: false });
      expect(isDeferredEnglishCatalogLoaded()).toBe(false);

      cleanup = mountNamesisApp(root);
      root.querySelector<HTMLButtonElement>("#btn-home-avatar-toggle")?.click();

      await vi.waitFor(() => {
        expect(root.querySelector("#home-daily-challenge-banner")).not.toBeNull();
        expect(root.querySelector("#home-solo-stats-strip")).not.toBeNull();
        const picker = root.querySelector<HTMLElement>("#home-avatar-picker");
        expect(picker).not.toBeNull();
        expect(picker?.hidden).toBe(false);
      });

      expect(isDeferredEnglishCatalogLoaded()).toBe(true);

      const dailyText = root.querySelector("#home-daily-challenge-banner")?.textContent ?? "";
      const stripText = root.querySelector("#home-solo-stats-strip")?.textContent ?? "";
      const pickerText = root.querySelector("#home-avatar-picker")?.textContent ?? "";

      expect(dailyText).toContain("Daily Challenge");
      expect(stripText).toContain("Your Solo Stats");
      expect(pickerText).toContain("Choose Avatar");
      expect(hebrewRe.test(dailyText)).toBe(false);
      expect(hebrewRe.test(stripText)).toBe(false);
      expect(hebrewRe.test(pickerText)).toBe(false);
    } finally {
      registerHeCatalog(deferredHeCatalog);
      registerLoadedDeferredModules({
        dailyChallengeBanner: dailyChallengeBannerModule,
        soloCareerStrip: soloCareerStripModule,
        avatarPicker: avatarPickerModule,
      });
    }
  });

  it("loads deferredEn when switching live from Hebrew to English with an open modal or room screen", async () => {
    resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });
    try {
      cleanup = mountNamesisApp(root);

      // Start Solo room in Hebrew (deferredEn not loaded yet)
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
      await vi.waitFor(() => {
        expect(root.querySelector("#btn-mode-custom")).not.toBeNull();
      });
      expect(isDeferredEnglishCatalogLoaded()).toBe(false);

      // Switch live to English via the top-bar switcher while in room screen
      root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
      await vi.waitFor(() => {
        expect(getLocale()).toBe("en");
        expect(isDeferredEnglishCatalogLoaded()).toBe(true);
        expect(root.textContent).toContain("Solo");
      });
      expect(t("title.soloLobby")).toBe("Solo Game");
    } finally {
      registerHeCatalog(deferredHeCatalog);
    }
  });

  it("retries ensureDeferredEnglishCatalog cleanly after a transient import failure while falling back to Hebrew", async () => {
    vi.resetModules();
    vi.doMock("@/i18n/deferredEn", () => {
      throw new Error("Simulated deferredEn chunk network error");
    });

    try {
      const freshI18n = await import("@/i18n");
      freshI18n.registerHeCatalog(deferredHeCatalog);
      await freshI18n.setLocale("en", { persist: false, includeDeferred: false });

      expect(freshI18n.isEnglishCatalogLoaded()).toBe(true);
      expect(freshI18n.isDeferredEnglishCatalogLoaded()).toBe(false);

      await expect(freshI18n.ensureDeferredEnglishCatalog()).rejects.toThrow();
      expect(freshI18n.isDeferredEnglishCatalogLoaded()).toBe(false);
      // Falls back to Hebrew without throwing
      expect(freshI18n.t("title.roundOf", { round: 2, roundsCount: 5 })).toBe("סיבוב 2 מתוך 5");

      // Subsequent attempt retries cleanly and resolves once the module is reachable again
      vi.doUnmock("@/i18n/deferredEn");
      await freshI18n.ensureDeferredEnglishCatalog();
      expect(freshI18n.isDeferredEnglishCatalogLoaded()).toBe(true);
      expect(freshI18n.t("title.roundOf", { round: 2, roundsCount: 5 })).toBe("Round 2 of 5");
    } finally {
      vi.doUnmock("@/i18n/deferredEn");
      vi.resetModules();
    }
  });

  it("keeps deferredHe unloaded during English sessions even when lazy UI mounts and recognizes loaded deferred English keys", async () => {
    resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });
    try {
      await setLocale("en", { persist: false });
      recordSoloGameResult({
        score: 320,
        won: true,
        rarestName: { name: "Calliope", count: 6098 },
      });

      cleanup = mountNamesisApp(root);

      // Returning solo player loads soloCareerStrip in English without fetching deferredHe
      await vi.waitFor(() => {
        expect(root.querySelector("#home-solo-stats-strip")).not.toBeNull();
      });
      expect(isDeferredEnglishCatalogLoaded()).toBe(true);
      expect(isDeferredHebrewCatalogLoaded()).toBe(false);
      expect(hasTranslationKey("title.roundOf")).toBe(true);

      // Opening a modal in English also never loads deferredHe
      root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();
      await vi.waitFor(() => {
        expect(root.querySelector("#modal-how-to-play")).not.toBeNull();
      });
      expect(isDeferredHebrewCatalogLoaded()).toBe(false);
      expect(root.querySelector("#modal-how-to-play")?.textContent).toContain(
        "How to Play Namesis",
      );
    } finally {
      registerHeCatalog(deferredHeCatalog);
    }
  });

  it("defers deferredHe at Hebrew Home boot and loads it on demand for deferred UI", async () => {
    resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });
    try {
      expect(getLocale()).toBe("he");
      expect(isDeferredHebrewCatalogLoaded()).toBe(false);
      expect(tLocale("he", "title.roundOf", { round: 2, roundsCount: 5 })).toBe("title.roundOf");

      cleanup = mountNamesisApp(root);
      expect(isDeferredHebrewCatalogLoaded()).toBe(false);

      // Opening a cached deferred modal in Hebrew awaits deferredHe before mounting
      root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();
      await vi.waitFor(() => {
        expect(root.querySelector("#modal-how-to-play")).not.toBeNull();
      });
      expect(isDeferredHebrewCatalogLoaded()).toBe(true);
      expect(t("title.roundOf", { round: 2, roundsCount: 5 })).toBe("סיבוב 2 מתוך 5");
    } finally {
      registerHeCatalog(deferredHeCatalog);
    }
  });

  it("loads deferredHe when switching live from English to Hebrew with open deferred UI", async () => {
    resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });
    try {
      await setLocale("en", { persist: false });
      cleanup = mountNamesisApp(root);

      // Start Solo room in English (deferredHe not loaded yet)
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
      await vi.waitFor(() => {
        expect(root.querySelector("#btn-mode-custom")).not.toBeNull();
      });
      expect(isDeferredEnglishCatalogLoaded()).toBe(true);
      expect(isDeferredHebrewCatalogLoaded()).toBe(false);

      // Switch live to Hebrew via the top-bar switcher while in room screen
      root.querySelector<HTMLButtonElement>("#btn-lang-switcher")?.click();
      await vi.waitFor(() => {
        expect(getLocale()).toBe("he");
        expect(isDeferredHebrewCatalogLoaded()).toBe(true);
        expect(root.textContent).toContain("משחק יחיד מול בוטים");
      });
      expect(t("title.soloLobby")).toBe("משחק יחיד");
    } finally {
      registerHeCatalog(deferredHeCatalog);
    }
  });

  it("retries ensureDeferredHebrewCatalog cleanly after a transient import failure", async () => {
    vi.resetModules();
    vi.doMock("@/i18n/deferredHe", () => {
      throw new Error("Simulated deferredHe chunk network error");
    });

    try {
      const freshI18n = await import("@/i18n");
      freshI18n.resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });

      expect(freshI18n.getLocale()).toBe("he");
      expect(freshI18n.isDeferredHebrewCatalogLoaded()).toBe(false);

      await expect(freshI18n.ensureDeferredHebrewCatalog()).rejects.toThrow();
      expect(freshI18n.isDeferredHebrewCatalogLoaded()).toBe(false);

      // Subsequent attempt retries cleanly and resolves once the module is reachable again
      vi.doUnmock("@/i18n/deferredHe");
      await freshI18n.ensureDeferredHebrewCatalog();
      expect(freshI18n.isDeferredHebrewCatalogLoaded()).toBe(true);
      expect(freshI18n.t("title.roundOf", { round: 2, roundsCount: 5 })).toBe("סיבוב 2 מתוך 5");
    } finally {
      vi.doUnmock("@/i18n/deferredHe");
      vi.resetModules();
    }
  });

  it("tags #btn-lang-switcher segments per H58 and uses child-span naming with single-language sr-only/title in both locales", async () => {
    cleanup = mountNamesisApp(root);

    const switcher = root.querySelector<HTMLButtonElement>("#btn-lang-switcher");
    expect(switcher).not.toBeNull();
    expect(switcher?.getAttribute("aria-label")).toBeNull();
    const [heSpan, dividerSpan, enSpan, srSpan] = Array.from(
      switcher?.querySelectorAll("span") ?? [],
    );

    expect(heSpan?.getAttribute("lang")).toBe("he");
    expect(enSpan?.getAttribute("lang")).toBe("en");
    expect(heSpan?.getAttribute("aria-hidden")).toBeNull();
    expect(enSpan?.getAttribute("aria-hidden")).toBeNull();
    expect(dividerSpan?.getAttribute("aria-hidden")).toBe("true");
    expect(srSpan?.className).toContain("sr-only");

    // Hebrew: single-language Hebrew sr-only suffix and title
    const heSr = srSpan?.textContent ?? "";
    const heTitle = switcher?.getAttribute("title") ?? "";
    expect(heSr.length).toBeGreaterThan(0);
    expect(/[A-Za-z]/.test(heSr)).toBe(false);
    expect(/[A-Za-z]/.test(heTitle)).toBe(false);

    // Switch to English: single-language English sr-only suffix and title
    switcher?.click();
    await vi.waitFor(() => {
      expect(document.documentElement.lang).toBe("en");
    });

    expect(switcher?.getAttribute("aria-label")).toBeNull();
    expect(heSpan?.getAttribute("lang")).toBe("he");
    expect(enSpan?.getAttribute("lang")).toBe("en");
    expect(heSpan?.getAttribute("aria-hidden")).toBeNull();
    expect(enSpan?.getAttribute("aria-hidden")).toBeNull();
    const enSr = srSpan?.textContent ?? "";
    const enTitle = switcher?.getAttribute("title") ?? "";
    expect(enSr.length).toBeGreaterThan(0);
    expect(/[\u0590-\u05FF]/.test(enSr)).toBe(false);
    expect(/[\u0590-\u05FF]/.test(enTitle)).toBe(false);
  });
});

describe("URL ?lang= parity, manifest neutrality, and bilingual landmarks", () => {
  const originalUrl = window.location.href;
  let root: HTMLDivElement;
  let cleanup: (() => void) | null = null;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    delete window.__NAMESIS_LOCALE__;
    resetI18nForTests({ clearCatalogCache: true });
    root = document.createElement("div");
    root.id = "app";
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    document.body.replaceChildren();
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", originalUrl);
    delete window.__NAMESIS_LOCALE__;
    resetI18nForTests();
  });

  it("extractLocaleFromUrl parses ?lang=he|en safely and rejects unsupported values and non-http(s) URLs", () => {
    expect(extractLocaleFromUrl("?lang=en")).toBe("en");
    expect(extractLocaleFromUrl("?lang=he")).toBe("he");
    expect(extractLocaleFromUrl("?lang=EN")).toBe("en");
    expect(extractLocaleFromUrl("?lang=%20he%20")).toBe("he");
    expect(extractLocaleFromUrl("https://namesis.netlify.app/?lang=en&country=US#top")).toBe("en");
    expect(extractLocaleFromUrl("http://localhost:5173/?room=K7P2M&lang=he")).toBe("he");
    expect(extractLocaleFromUrl("/?lang=en#hash")).toBe("en");

    expect(extractLocaleFromUrl("?lang=fr")).toBeNull();
    expect(extractLocaleFromUrl("?lang=en-US")).toBeNull();
    expect(extractLocaleFromUrl("?lang=")).toBeNull();
    expect(extractLocaleFromUrl("?country=US&room=K7P2M")).toBeNull();
    expect(extractLocaleFromUrl("javascript:alert(1)?lang=en")).toBeNull();
    expect(extractLocaleFromUrl("file:///index.html?lang=en")).toBeNull();
    expect(extractLocaleFromUrl("data:text/html,?lang=en")).toBeNull();
    expect(extractLocaleFromUrl("")).toBeNull();
  });

  it("extractCountryHintFromUrl reads country first then c and rejects invalid values or non-http(s) URLs", () => {
    expect(extractCountryHintFromUrl("?country=US")).toBe("US");
    expect(extractCountryHintFromUrl("?country=il")).toBe("IL");
    expect(extractCountryHintFromUrl("?c=US")).toBe("US");
    expect(extractCountryHintFromUrl("?daily=2026-05-01&c=US&target=420")).toBe("US");
    expect(extractCountryHintFromUrl("?preset=1f&c=us&n=Mix")).toBe("US");
    expect(extractCountryHintFromUrl("?country=IL&c=US")).toBe("IL");
    expect(extractCountryHintFromUrl("?country=INVALID&c=US")).toBe("US");
    expect(extractCountryHintFromUrl("https://namesis.netlify.app/?c=US#top")).toBe("US");
    expect(extractCountryHintFromUrl("?c=GB")).toBe("GB");
    expect(extractCountryHintFromUrl("?c=FR")).toBe("FR");
    expect(extractCountryHintFromUrl("?c=DE")).toBeNull();
    expect(extractCountryHintFromUrl("?c=")).toBeNull();
    expect(extractCountryHintFromUrl("javascript:alert(1)?c=US")).toBeNull();
    expect(extractCountryHintFromUrl("")).toBeNull();
  });

  it("resolveInitialLocale prioritizes ?lang=, saved preference, ?country=US/?c=US, and browser languages", () => {
    expect(
      resolveInitialLocale({
        urlSearch: "?lang=en",
        saved: "he",
        browserLanguages: ["he-IL"],
      }),
    ).toBe("en");
    expect(
      resolveInitialLocale({
        urlSearch: "?lang=he",
        saved: "en",
        browserLanguages: ["en-US"],
      }),
    ).toBe("he");
    expect(
      resolveInitialLocale({
        urlSearch: "?country=US&lang=he",
        saved: null,
        browserLanguages: ["en-US"],
      }),
    ).toBe("he");
    expect(
      resolveInitialLocale({
        urlSearch: "?daily=2026-05-01&c=US&target=420&lang=he",
        saved: null,
        browserLanguages: ["en-US"],
      }),
    ).toBe("he");
    expect(
      resolveInitialLocale({
        urlSearch: "?lang=fr",
        saved: "en",
        browserLanguages: ["he-IL"],
      }),
    ).toBe("en");
    expect(
      resolveInitialLocale({
        urlSearch: "?lang=invalid",
        saved: null,
        browserLanguages: ["en-US"],
      }),
    ).toBe("en");
    expect(
      resolveInitialLocale({
        urlSearch: "?country=US",
        saved: null,
        browserLanguages: ["he-IL"],
      }),
    ).toBe("en");
    expect(
      resolveInitialLocale({
        urlSearch: "?daily=2026-05-01&c=US&target=420",
        saved: null,
        browserLanguages: ["he-IL"],
      }),
    ).toBe("en");
    expect(
      resolveInitialLocale({
        urlSearch: "?preset=1f&c=US",
        saved: null,
        browserLanguages: ["fr-FR"],
      }),
    ).toBe("en");
    expect(
      resolveInitialLocale({
        urlSearch: "?country=US",
        saved: "he",
        browserLanguages: ["en-US"],
      }),
    ).toBe("he");
    expect(
      resolveInitialLocale({
        urlSearch: "?daily=2026-05-01&c=US&target=420",
        saved: "he",
        browserLanguages: ["en-US"],
      }),
    ).toBe("he");
    expect(
      resolveInitialLocale({
        urlSearch: "?country=IL&c=US",
        saved: null,
        browserLanguages: ["he-IL"],
      }),
    ).toBe("he");

    window.history.replaceState({}, "", "/?lang=en");
    saveUiLanguage("he");
    expect(resolveInitialLocale()).toBe("en");

    window.localStorage.clear();
    window.history.replaceState({}, "", "/?daily=2026-05-01&c=US&target=420");
    expect(resolveInitialLocale()).toBe("en");
  });

  it("applyDocumentLocale swaps <link rel=manifest> href between English and Hebrew manifests", () => {
    const existing = document.head.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    const created = !existing;
    const manifestLink = existing ?? document.createElement("link");
    manifestLink.rel = "manifest";
    manifestLink.setAttribute("href", "/manifest.webmanifest");
    if (created) {
      document.head.appendChild(manifestLink);
    }

    try {
      applyDocumentLocale("en");
      expect(manifestLink.getAttribute("href")).toBe("/manifest.en.webmanifest");

      applyDocumentLocale("he");
      expect(manifestLink.getAttribute("href")).toBe("/manifest.webmanifest");
    } finally {
      if (created) {
        manifestLink.remove();
      } else {
        manifestLink.setAttribute("href", "/manifest.webmanifest");
      }
    }
  });

  it("boots into English LTR on ?lang=en without overwriting saved namesis_ui_lang_v1 preference", async () => {
    saveUiLanguage("he");
    window.history.replaceState({}, "", "/?lang=en");

    const initial = resolveInitialLocale();
    applyDocumentLocale(initial);
    const locale = initial === "en" ? await setLocale("en", { persist: false }) : initial;
    expect(locale).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dir).toBe("ltr");
    expect(window.localStorage.getItem(UI_LANG_STORAGE_KEY)).toBe("he");
  });

  it("pre-paint ES5 script in index.html respects ?lang=he|en ahead of localStorage", () => {
    const indexHtml = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    const bootStylesIndex = indexHtml.indexOf('id="namesis-boot-styles"');
    const scriptMatch = indexHtml.slice(0, bootStylesIndex).match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    const prePaintScript = scriptMatch![1] ?? "";

    // ?lang=en overrides saved "he"
    saveUiLanguage("he");
    window.history.replaceState({}, "", "/?country=US&lang=en");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dir).toBe("ltr");

    // ?lang=he overrides saved "en"
    saveUiLanguage("en");
    window.history.replaceState({}, "", "/?lang=he");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("he");
    expect(document.documentElement.lang).toBe("he");
    expect(document.documentElement.dir).toBe("rtl");

    // Invalid ?lang= falls back to saved "en"
    saveUiLanguage("en");
    window.history.replaceState({}, "", "/?lang=fr");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dir).toBe("ltr");

    // ?country=US without ?lang= or saved locale selects English LTR
    window.localStorage.clear();
    window.history.replaceState({}, "", "/?country=US");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dir).toBe("ltr");

    // Saved "he" takes precedence over ?country=US when ?lang= is absent
    saveUiLanguage("he");
    window.history.replaceState({}, "", "/?country=US");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("he");
    expect(document.documentElement.lang).toBe("he");
    expect(document.documentElement.dir).toBe("rtl");

    // Explicit ?lang=he overrides ?country=US even without saved locale
    window.localStorage.clear();
    window.history.replaceState({}, "", "/?country=US&lang=he");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("he");
    expect(document.documentElement.lang).toBe("he");
    expect(document.documentElement.dir).toBe("rtl");

    // ?c=US (daily/preset deep link) without ?lang= or saved locale selects English LTR
    window.localStorage.clear();
    window.history.replaceState({}, "", "/?daily=2026-05-01&c=US&target=420");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(document.documentElement.dir).toBe("ltr");

    // Saved "he" takes precedence over ?c=US when ?lang= is absent
    saveUiLanguage("he");
    window.history.replaceState({}, "", "/?preset=1f&c=US");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("he");
    expect(document.documentElement.lang).toBe("he");
    expect(document.documentElement.dir).toBe("rtl");

    // Explicit ?lang=he overrides ?c=US even without saved locale
    window.localStorage.clear();
    window.history.replaceState({}, "", "/?preset=1f&c=US&lang=he");
    // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
    window.eval(prePaintScript);
    expect(window.__NAMESIS_LOCALE__).toBe("he");
    expect(document.documentElement.lang).toBe("he");
    expect(document.documentElement.dir).toBe("rtl");

    // country=IL takes precedence over c=US
    window.localStorage.clear();
    window.history.replaceState({}, "", "/?country=IL&c=US");
    const origLangs = Object.getOwnPropertyDescriptor(navigator, "languages");
    Object.defineProperty(navigator, "languages", { value: ["he-IL"], configurable: true });
    try {
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
      window.eval(prePaintScript);
      expect(window.__NAMESIS_LOCALE__).toBe("he");
      expect(document.documentElement.lang).toBe("he");
      expect(document.documentElement.dir).toBe("rtl");
    } finally {
      if (origLangs) {
        Object.defineProperty(navigator, "languages", origLangs);
      } else {
        delete (navigator as { languages?: unknown }).languages;
      }
    }
  });

  it("pre-paint ES5 script synchronously selects link[rel=manifest] and keeps static fallback inside <noscript>", () => {
    const indexHtml = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    const htmlWithoutNoscript = indexHtml.replace(/<noscript>[\s\S]*?<\/noscript>/gi, "");
    expect(htmlWithoutNoscript).not.toMatch(/<link\s+[^>]*rel=["']manifest["'][^>]*>/i);
    expect(indexHtml).toMatch(
      /<noscript>\s*<link\s+rel=["']manifest["']\s+href=["']\/manifest\.webmanifest["']\s*\/?>\s*<\/noscript>/i,
    );

    const bootStylesIndex = indexHtml.indexOf('id="namesis-boot-styles"');
    const scriptMatch = indexHtml.slice(0, bootStylesIndex).match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    const prePaintScript = scriptMatch![1] ?? "";

    const origLangs = Object.getOwnPropertyDescriptor(navigator, "languages");
    for (const existing of document.querySelectorAll('link[rel="manifest"]')) {
      existing.remove();
    }

    const assertSingleManifestHref = (expectedHref: string) => {
      const links = document.querySelectorAll('link[rel="manifest"]');
      expect(links).toHaveLength(1);
      expect(links[0]?.getAttribute("href")).toBe(expectedHref);
    };

    try {
      // 1. ?lang=en inserts /manifest.en.webmanifest
      window.localStorage.clear();
      window.history.replaceState({}, "", "/?lang=en");
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
      window.eval(prePaintScript);
      assertSingleManifestHref("/manifest.en.webmanifest");

      // 2. ?country=US updates the single link to /manifest.en.webmanifest
      window.localStorage.clear();
      window.history.replaceState({}, "", "/?country=US");
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
      window.eval(prePaintScript);
      assertSingleManifestHref("/manifest.en.webmanifest");

      // 3. ?c=US selects /manifest.en.webmanifest
      window.localStorage.clear();
      window.history.replaceState({}, "", "/?daily=2026-05-01&c=US&target=420");
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
      window.eval(prePaintScript);
      assertSingleManifestHref("/manifest.en.webmanifest");

      // 4. Saved "en" preference selects /manifest.en.webmanifest
      saveUiLanguage("en");
      window.history.replaceState({}, "", "/");
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
      window.eval(prePaintScript);
      assertSingleManifestHref("/manifest.en.webmanifest");

      // 5. English navigator.languages selects /manifest.en.webmanifest
      window.localStorage.clear();
      window.history.replaceState({}, "", "/");
      Object.defineProperty(navigator, "languages", {
        value: ["en-US", "he-IL"],
        configurable: true,
      });
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
      window.eval(prePaintScript);
      assertSingleManifestHref("/manifest.en.webmanifest");

      // 6. ?lang=he selects /manifest.webmanifest
      window.history.replaceState({}, "", "/?lang=he");
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
      window.eval(prePaintScript);
      assertSingleManifestHref("/manifest.webmanifest");

      // 7. Hebrew navigator.languages selects /manifest.webmanifest
      window.localStorage.clear();
      window.history.replaceState({}, "", "/");
      Object.defineProperty(navigator, "languages", {
        value: ["he-IL", "en-US"],
        configurable: true,
      });
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline pre-paint locale script
      window.eval(prePaintScript);
      assertSingleManifestHref("/manifest.webmanifest");
    } finally {
      if (origLangs) {
        Object.defineProperty(navigator, "languages", origLangs);
      } else {
        delete (navigator as { languages?: unknown }).languages;
      }
      for (const link of document.querySelectorAll('link[rel="manifest"]')) {
        link.remove();
      }
    }
  });

  it("keeps public/manifest.webmanifest direction-neutral while preserving bilingual metadata and start_url", () => {
    const manifest = JSON.parse(
      readFileSync(resolve(process.cwd(), "public/manifest.webmanifest"), "utf8"),
    ) as Record<string, unknown>;

    expect("lang" in manifest).toBe(false);
    expect(manifest["dir"]).toBe("auto");
    expect(manifest["start_url"]).toBe("/");
    expect(String(manifest["name"])).toContain("משחק השמות הנדירים");
    expect(String(manifest["name"])).toContain("Rare Names Party Game");
    expect(String(manifest["description"])).toContain("משחק מסיבות");
    expect(String(manifest["description"])).toContain("rare names party game");
  });

  it("publishes public/manifest.en.webmanifest with shared id, English metadata, localized shortcuts, and English screenshot labels", () => {
    const repoRoot = process.cwd();
    const manifest = JSON.parse(
      readFileSync(resolve(repoRoot, "public/manifest.en.webmanifest"), "utf8"),
    ) as {
      id?: string;
      lang?: string;
      dir?: string;
      start_url?: string;
      name?: string;
      short_name?: string;
      description?: string;
      shortcuts?: Array<{
        name?: string;
        short_name?: string;
        description?: string;
        url?: string;
      }>;
      screenshots?: Array<{
        src?: string;
        sizes?: string;
        type?: string;
        form_factor?: string;
        label?: string;
      }>;
    };
    const heManifest = JSON.parse(
      readFileSync(resolve(repoRoot, "public/manifest.webmanifest"), "utf8"),
    ) as {
      screenshots?: Array<{ src?: string; form_factor?: string }>;
    };

    const hebrewPattern = /[\u0590-\u05FF]/;
    expect(manifest.id).toBe("/");
    expect(manifest.lang).toBe("en");
    expect(manifest.dir).toBe("ltr");
    expect(manifest.start_url).toBe("/?lang=en");
    expect(manifest.name).toBeTruthy();
    expect(manifest.description).toBeTruthy();
    expect(manifest.name).not.toMatch(hebrewPattern);
    expect(manifest.description).not.toMatch(hebrewPattern);

    const dailyShortcut = manifest.shortcuts?.find((s) => s.url === "/?mode=daily&lang=en");
    const soloShortcut = manifest.shortcuts?.find((s) => s.url === "/?mode=solo&lang=en");
    expect(dailyShortcut).toBeDefined();
    expect(soloShortcut).toBeDefined();
    for (const shortcut of [dailyShortcut!, soloShortcut!]) {
      expect(shortcut.name).toBeTruthy();
      expect(shortcut.short_name).toBeTruthy();
      expect(shortcut.description).toBeTruthy();
      expect(shortcut.name).not.toMatch(hebrewPattern);
      expect(shortcut.short_name).not.toMatch(hebrewPattern);
      expect(shortcut.description).not.toMatch(hebrewPattern);
    }

    const narrowShot = manifest.screenshots?.find((s) => s.form_factor === "narrow");
    const wideShot = manifest.screenshots?.find((s) => s.form_factor === "wide");
    expect(narrowShot).toBeDefined();
    expect(wideShot).toBeDefined();
    expect(narrowShot?.src).toBe("/screenshots/mobile-home-en.png");
    expect(narrowShot?.sizes).toBe("390x844");
    expect(narrowShot?.type).toBe("image/png");
    expect(wideShot?.src).toBe("/screenshots/desktop-home-en.png");
    expect(wideShot?.sizes).toBe("1280x800");
    expect(wideShot?.type).toBe("image/png");

    const heScreenshotSrcs = new Set(heManifest.screenshots?.map((s) => s.src) ?? []);
    for (const [shot, expectedWidth, expectedHeight] of [
      [narrowShot!, 390, 844],
      [wideShot!, 1280, 800],
    ] as const) {
      expect(shot.label).toBeTruthy();
      expect(shot.label).not.toMatch(hebrewPattern);
      expect(heScreenshotSrcs.has(shot.src)).toBe(false);
      const localPath = resolve(repoRoot, "public", shot.src!.replace(/^\/+/, ""));
      expect(existsSync(localPath)).toBe(true);
      const pngBytes = readFileSync(localPath);
      // Verify PNG signature and IHDR width/height match manifest sizes
      expect(pngBytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(
        true,
      );
      expect(pngBytes.readUInt32BE(16)).toBe(expectedWidth);
      expect(pngBytes.readUInt32BE(20)).toBe(expectedHeight);
    }
  });

  it("labels both static and noscript overview landmarks bilingually with English h3 subheadings", () => {
    const indexHtml = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    const doc = new DOMParser().parseFromString(indexHtml, "text/html");

    const staticOverview = doc.getElementById("namesis-static-overview");
    expect(staticOverview).not.toBeNull();
    expect(staticOverview?.getAttribute("aria-labelledby")).toBe(
      "namesis-overview-heading namesis-overview-heading-en",
    );
    expect(doc.getElementById("namesis-overview-heading")?.tagName).toBe("H2");
    expect(doc.getElementById("namesis-overview-heading-en")?.tagName).toBe("H2");
    const staticEnSection = staticOverview?.querySelector('[dir="ltr"][lang="en"]');
    const staticEnH3 = staticEnSection?.querySelector("h3.namesis-overview-subheading");
    expect(staticEnH3).not.toBeNull();
    expect(staticEnH3?.textContent?.trim().length).toBeGreaterThan(0);

    const noscriptMatches = [...indexHtml.matchAll(/<noscript>([\s\S]*?)<\/noscript>/g)];
    const bodyNoscriptHtml = noscriptMatches[noscriptMatches.length - 1]?.[1] ?? "";
    const noscriptDoc = new DOMParser().parseFromString(bodyNoscriptHtml, "text/html");
    const noscriptGuide = noscriptDoc.querySelector("section.namesis-overview-card");
    expect(noscriptGuide).not.toBeNull();
    expect(noscriptGuide?.getAttribute("aria-labelledby")).toBe(
      "namesis-noscript-guide-heading namesis-noscript-guide-heading-en",
    );
    expect(noscriptDoc.getElementById("namesis-noscript-guide-heading")?.tagName).toBe("H2");
    expect(noscriptDoc.getElementById("namesis-noscript-guide-heading-en")?.tagName).toBe("H2");
    const noscriptEnSection = noscriptGuide?.querySelector('[dir="ltr"][lang="en"]');
    const noscriptEnH3 = noscriptEnSection?.querySelector("h3.namesis-overview-subheading");
    expect(noscriptEnH3).not.toBeNull();
    expect(noscriptEnH3?.textContent?.trim().length).toBeGreaterThan(0);
  });

  it("localizes nav.fullscreen* labels, tooltips, and toasts in Hebrew and English", async () => {
    resetI18nForTests();
    expect(t("nav.fullscreenEnter")).toBe("מסך מלא");
    expect(t("nav.fullscreenExit")).toBe("יציאה ממסך מלא");
    expect(t("nav.fullscreenEnterTitle")).toBe("מעבר למסך מלא (F)");
    expect(t("nav.fullscreenExitTitle")).toBe("יציאה ממסך מלא (F)");
    expect(t("nav.fullscreenEnteredToast")).toBe("מצב מסך מלא הופעל");
    expect(t("nav.fullscreenExitedToast")).toBe("יציאה ממצב מסך מלא");

    await setLocale("en", { persist: false });
    expect(t("nav.fullscreenEnter")).toBe("Enter fullscreen");
    expect(t("nav.fullscreenExit")).toBe("Exit fullscreen");
    expect(t("nav.fullscreenEnterTitle")).toBe("Enter fullscreen (F)");
    expect(t("nav.fullscreenExitTitle")).toBe("Exit fullscreen (F)");
    expect(t("nav.fullscreenEnteredToast")).toBe("Fullscreen enabled");
    expect(t("nav.fullscreenExitedToast")).toBe("Exited fullscreen");
  });

  it("localizes Friendly Nicknames wire error codes in Hebrew and English", async () => {
    resetI18nForTests();
    const codes = [
      "FRIENDLY_NICKNAMES_ENFORCED",
      "FRIENDLY_NICKNAMES_INACTIVE",
      "NICKNAME_REROLLS_EXHAUSTED",
    ] as const;

    for (const code of codes) {
      expect(hasTranslationKey(`we.${code}`)).toBe(true);
    }

    expect(t("we.FRIENDLY_NICKNAMES_ENFORCED")).toBe(
      "לא ניתן להזין כינוי מותאם אישית כשמצב כינויים ידידותיים פעיל",
    );
    expect(t("we.FRIENDLY_NICKNAMES_INACTIVE")).toBe(
      "הגרלת כינוי זמינה רק כשמצב כינויים ידידותיים פעיל",
    );
    expect(t("we.NICKNAME_REROLLS_EXHAUSTED")).toBe("לא נותרו הגרלות כינוי");

    await setLocale("en", { persist: false });
    expect(t("we.FRIENDLY_NICKNAMES_ENFORCED")).toBe(
      "Custom nicknames are disabled while Friendly Nicknames mode is active",
    );
    expect(t("we.FRIENDLY_NICKNAMES_INACTIVE")).toBe(
      "Nickname reroll is only available while Friendly Nicknames mode is active",
    );
    expect(t("we.NICKNAME_REROLLS_EXHAUSTED")).toBe("No nickname rerolls remaining");
  });

  it("localizes Team Mode wire error codes in Hebrew and English via localizeWireError without fallback", async () => {
    resetI18nForTests();
    const rawFallback = "__RAW_ENGLISH_FALLBACK__";

    expect(localizeWireError("TEAM_LOBBY_ONLY", rawFallback, "room")).toBe(
      "ניתן לשנות קבוצות רק בלובי",
    );
    expect(localizeWireError("TEAM_MODE_INACTIVE", rawFallback, "room")).toBe(
      "מצב קבוצות אינו פעיל בחדר זה",
    );
    expect(localizeWireError("INVALID_TEAM", rawFallback, "room")).toBe("הקבוצה שנבחרה אינה קיימת");

    await setLocale("en", { persist: false });
    expect(localizeWireError("TEAM_LOBBY_ONLY", rawFallback, "room")).toBe(
      "Teams can only be changed in the lobby",
    );
    expect(localizeWireError("TEAM_MODE_INACTIVE", rawFallback, "room")).toBe(
      "Team Mode is not active in this room",
    );
    expect(localizeWireError("INVALID_TEAM", rawFallback, "room")).toBe(
      "Requested team does not exist",
    );
  });

  it("guardrail: every HostErrorCode and ClientTransportErrorCode in src/types.ts resolves without raw English fallback", async () => {
    const typesSource = readFileSync(resolve(process.cwd(), "src/types.ts"), "utf8");
    const extractUnionLiterals = (typeName: string): string[] => {
      const match = typesSource.match(
        new RegExp(`export\\s+type\\s+${typeName}\\s*=([\\s\\S]*?);`),
      );
      expect(match, `Could not find union type ${typeName} in src/types.ts`).not.toBeNull();
      const literals = Array.from(match![1]!.matchAll(/"([A-Z0-9_]+)"/g), (m) => m[1]!);
      expect(literals.length, `${typeName} should have at least one literal`).toBeGreaterThan(0);
      return literals;
    };

    const allErrorCodes = [
      ...new Set([
        ...extractUnionLiterals("HostErrorCode"),
        ...extractUnionLiterals("ClientTransportErrorCode"),
      ]),
    ];

    const sentinel = "__RAW_ENGLISH_FALLBACK__";
    for (const locale of ["he", "en"] as const) {
      resetI18nForTests();
      if (locale === "en") {
        await setLocale("en", { persist: false });
      }
      const genericHome = t("we.homeDef");
      const genericRoom = t("we.roomDef");

      for (const code of allErrorCodes) {
        const resolved = localizeWireError(code, sentinel, "room");
        expect(resolved, `Error code ${code} fell back to raw text in ${locale} locale`).not.toBe(
          sentinel,
        );
        expect(
          resolved,
          `Error code ${code} fell back to generic home/room error in ${locale} locale`,
        ).not.toBe(genericHome);
        expect(
          resolved,
          `Error code ${code} fell back to generic home/room error in ${locale} locale`,
        ).not.toBe(genericRoom);
        expect(
          resolved.trim().length,
          `Error code ${code} resolved empty in ${locale}`,
        ).toBeGreaterThan(0);
      }
    }
  });
});
