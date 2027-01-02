import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCountryMeta } from "@/data/countryMeta";
import { getConstraintById, validateLiveInput } from "@/engine/constraints";
import { getDailyDateKey, getDailyPuzzleNumber } from "@/engine/dailyDate";
import { createRoomState } from "@/engine/room";
import {
  formatLocalizedList,
  getLocale,
  hasTranslationKey,
  isDeferredEnglishCatalogLoaded,
  isDeferredHebrewCatalogLoaded,
  isEnglishCatalogLoaded,
  registerHeCatalog,
  resetI18nForTests,
  setLocale,
  t,
  tLocale,
  type UiLocale,
} from "@/i18n";
import { deferredEnCatalog } from "@/i18n/deferredEn";
import { deferredHeCatalog } from "@/i18n/deferredHe";
import { enCatalog } from "@/i18n/en";
import { heCatalog } from "@/i18n/he";
import { recordDailyChallengeResult, recordSoloGameResult } from "@/network/matchRecorder";
import { mountNamesisApp } from "@/ui/app";
import * as avatarPickerModule from "@/ui/components/avatarPicker";
import * as dailyChallengeBannerModule from "@/ui/components/dailyChallengeBanner";
import * as soloCareerStripModule from "@/ui/components/soloCareerStrip";
import { registerLoadedDeferredModules } from "@/ui/lazyModules";
import {
  avatarPickerLoader,
  dailyChallengeBannerLoader,
  soloCareerStripLoader,
} from "@/ui/loaders/componentLoaders";
import { getLobbyModePresets } from "@/ui/screens/lobby";
import { createPodiumScreen } from "@/ui/screens/podium";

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
      "src/ui/components/countryPickerSearch.ts",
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
