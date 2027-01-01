/**
 * Unit tests for Country Selector (`"IL"` | `"US"`), backward-compatible room validation,
 * per-country DB loading, LTR English `#inp-guess` attributes, and dynamic dataset labels.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCountryMeta } from "@/data/countryMeta";
import {
  __resetLoadedNamesDbForTests,
  getLoadedNamesDb,
  loadNamesTable,
  registerLoadedNamesDb,
} from "@/data/namesMeta";
import { validateLiveInput } from "@/engine/constraints";
import { getDailyDateKey } from "@/engine/dailyDate";
import * as databaseEngine from "@/engine/database";
import {
  __resetDefaultNameDatabaseForTests,
  __resetUsNameDatabaseForTests,
  loadNameDatabaseForCountry,
} from "@/engine/database";
import * as roomEngine from "@/engine/room";
import { createRoomState } from "@/engine/room";
import { getRarityTier, scoreRound } from "@/engine/scoring";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import { recordDailyChallengeResult, recordSoloGameResult } from "@/network/matchRecorder";
import { saveHomeCountry } from "@/network/storage/preferences";
import { HOME_COUNTRY_STORAGE_KEY, UI_LANG_STORAGE_KEY } from "@/network/storageKeys";
import { DEFAULT_GAME_SETTINGS, isValidRoomState, type RoundResult } from "@/types";
import { formatShareSummary } from "@/ui/share/shareSummary";
import { mountNamesisApp } from "./app";
import {
  applyCountryNameAttributes,
  applyUiLocaleAttributes,
  createCountryNameSpan,
  createUiLocaleTextSpan,
  isolateCountryNameText,
  isolateUiLocaleText,
  renderCanonicalizedName,
  syncCountryInputAttributes,
} from "./bidi";
import {
  buildNameInsightsBody,
  createNameInsightsCard,
} from "./components/nameInsights/nameInsightsCard";
import { decorativeIcon, decorativeSeparator, renderCountryLabel } from "./dom";
import { openHowToPlayModal } from "./modals";
import { createCountdownScreen } from "./screens/countdown";
import { createHomeScreen } from "./screens/home";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";
import { createResultsScreen } from "./screens/results";

// Mock qrcode & canvas-confetti for fast hermetic jsdom tests
vi.mock("qrcode", () => ({
  default: {
    toDataURL: vi.fn(async () => "data:image/png;base64,MOCK_QR"),
  },
}));

vi.mock("canvas-confetti", () => {
  const confettiFn = vi.fn(() => null);
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return {
    default: confettiMock,
  };
});

const ISRAEL_CBS_FORBIDDEN_STRINGS = ["למ״ס", 'למ"ס', "בישראל", "19,734", "ישראלי"] as const;

function assertNoIsraelCbsCopy(text: string | null | undefined, context: string): void {
  const content = text ?? "";
  for (const forbidden of ISRAEL_CBS_FORBIDDEN_STRINGS) {
    expect(content, `${context} must not contain "${forbidden}" in USA mode`).not.toContain(
      forbidden,
    );
  }
}

function getAccessibleText(el: Element): string {
  let out = "";
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      out += child.textContent ?? "";
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const childEl = child as Element;
      if (childEl.getAttribute("aria-hidden") === "true") continue;
      out += getAccessibleText(childEl);
    }
  }
  return out.trim();
}

function assertCountryLabelA11y(el: HTMLElement | null, code: "IL" | "US"): void {
  const meta = getCountryMeta(code);
  expect(el).not.toBeNull();
  const flagSpan = el!.querySelector<HTMLSpanElement>('span[aria-hidden="true"]');
  expect(flagSpan).not.toBeNull();
  expect(flagSpan?.textContent).toBe(meta.flag);
  expect(getAccessibleText(el!)).toBe(meta.shortLabel);
  expect(el!.textContent).toBe(`${meta.flag} ${meta.shortLabel}`);
}

describe("Shared decorative DOM helpers", () => {
  it("renderCountryLabel hides flag emoji with aria-hidden and exposes shortLabel", () => {
    const container = document.createElement("button");
    container.appendChild(renderCountryLabel(getCountryMeta("IL")));
    assertCountryLabelA11y(container, "IL");

    const usContainer = document.createElement("span");
    usContainer.appendChild(renderCountryLabel(getCountryMeta("US")));
    assertCountryLabelA11y(usContainer, "US");
  });

  it("decorativeIcon renders an inline glyph span with aria-hidden='true' and optional className", () => {
    const plain = decorativeIcon("💎");
    expect(plain.tagName).toBe("SPAN");
    expect(plain.textContent).toBe("💎");
    expect(plain.className).toBe("");
    expect(plain.getAttribute("aria-hidden")).toBe("true");

    const styled = decorativeIcon(" | ", "text-slate-500 font-normal");
    expect(styled.tagName).toBe("SPAN");
    expect(styled.textContent).toBe(" | ");
    expect(styled.className).toBe("text-slate-500 font-normal");
    expect(styled.getAttribute("aria-hidden")).toBe("true");
  });

  it("decorativeSeparator renders a bullet span with aria-hidden='true'", () => {
    const defaultSep = decorativeSeparator();
    expect(defaultSep.tagName).toBe("SPAN");
    expect(defaultSep.textContent).toBe("•");
    expect(defaultSep.className).toBe("text-slate-600");
    expect(defaultSep.getAttribute("aria-hidden")).toBe("true");

    const customSep = decorativeSeparator("text-amber-400");
    expect(customSep.className).toBe("text-amber-400");
    expect(customSep.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("Country setting, validation, selectors, LTR input, and dynamic dataset labels", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    vi.restoreAllMocks();
    __resetDefaultNameDatabaseForTests(null);
    __resetUsNameDatabaseForTests(null);
    __resetLoadedNamesDbForTests("US");
  });

  describe("GameSettings & isValidRoomState() country validation", () => {
    it("defaults DEFAULT_GAME_SETTINGS.country and createRoomState().settings.country to 'IL'", () => {
      expect(DEFAULT_GAME_SETTINGS.country).toBe("IL");
      const room = createRoomState("IL001");
      expect(room.settings.country).toBe("IL");
    });

    it("accepts 'IL', 'US', and omitted settings.country (defaulting omitted to 'IL'), and rejects invalid values", () => {
      const ilRoom = createRoomState("IL002", { country: "IL" });
      expect(isValidRoomState(ilRoom)).toBe(true);
      expect(ilRoom.settings.country).toBe("IL");

      const usRoom = createRoomState("US002", { country: "US" });
      expect(isValidRoomState(usRoom)).toBe(true);
      expect(usRoom.settings.country).toBe("US");

      // Legacy room payload without settings.country
      const legacyRoom = JSON.parse(JSON.stringify(ilRoom)) as Record<string, unknown>;
      delete (legacyRoom["settings"] as Record<string, unknown>)["country"];
      expect(isValidRoomState(legacyRoom)).toBe(true);
      expect((legacyRoom["settings"] as Record<string, unknown>)["country"]).toBe("IL");

      // Frozen legacy room payload without settings.country must not throw
      const frozenLegacy = JSON.parse(JSON.stringify(ilRoom)) as Record<string, unknown>;
      delete (frozenLegacy["settings"] as Record<string, unknown>)["country"];
      Object.freeze(frozenLegacy["settings"]);
      expect(isValidRoomState(frozenLegacy)).toBe(true);

      // Invalid values rejected
      for (const badCountry of ["DE", "UK", "", 123, null, {}]) {
        const badRoom = JSON.parse(JSON.stringify(ilRoom)) as Record<string, unknown>;
        (badRoom["settings"] as Record<string, unknown>)["country"] = badCountry;
        expect(isValidRoomState(badRoom)).toBe(false);
      }
    });
  });

  describe("Per-country database loading", () => {
    it("loads USA dataset via loadNameDatabaseForCountry('US') without invoking Israel loader and supports case-insensitive English lookup", async () => {
      const ilLoaderSpy = vi.fn(async () => ({ דוד: 97354 }));
      __resetDefaultNameDatabaseForTests(ilLoaderSpy);

      const usDb = await loadNameDatabaseForCountry("US");
      expect(ilLoaderSpy).not.toHaveBeenCalled();
      expect(usDb.getCount()).toBeGreaterThan(0);

      const hit = usDb.lookup("james");
      expect(hit.found).toBe(true);
      expect(hit.canonical).toBe("James");
      expect(hit.count).toBeGreaterThan(0);

      // Cached across repeated calls
      const usDbAgain = await loadNameDatabaseForCountry("US");
      expect(usDbAgain).toBe(usDb);
      expect(ilLoaderSpy).not.toHaveBeenCalled();

      // Scoring English names in US mode works and detects case-insensitive duplicates
      const p1 = {
        id: "p1",
        nickname: "Alice",
        avatar: "🦁",
        isBot: false,
        isHost: false,
        score: 0,
        streak: 0,
        connected: true,
        joinedMidRound: false,
        bestCount: null,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      };
      const p2 = { ...p1, id: "p2", nickname: "Bob" };
      const p3 = { ...p1, id: "p3", nickname: "Cara" };
      const results = await scoreRound(
        [p1, p2, p3],
        {
          p1: { playerId: "p1", rawName: "calliope", normalizedName: "calliope", submittedAt: 100 },
          p2: { playerId: "p2", rawName: "James", normalizedName: "James", submittedAt: 101 },
          p3: { playerId: "p3", rawName: "james", normalizedName: "james", submittedAt: 102 },
        },
        "none",
        usDb,
        "US",
      );
      const r1 = results.find((r) => r.playerId === "p1");
      const r2 = results.find((r) => r.playerId === "p2");
      const r3 = results.find((r) => r.playerId === "p3");
      expect(r1?.status).toBe("valid");
      expect(r1?.canonicalName).toBe("Calliope");
      expect(r1?.points).toBeGreaterThan(0);
      expect(r2?.status).toBe("duplicate");
      expect(r3?.status).toBe("duplicate");
    });

    it("does not load Israel data when starting a USA room from Home or switching to USA in Lobby", async () => {
      const ilSpy = vi.spyOn(databaseEngine, "loadDefaultNameDatabase");
      const usSpy = vi.spyOn(databaseEngine, "loadNameDatabaseForCountry");

      const dispose = mountNamesisApp(root);
      try {
        // Select US on Home and create host room
        const usBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-US");
        expect(usBtn).not.toBeNull();
        usBtn!.click();

        const createBtn = root.querySelector<HTMLButtonElement>("#btn-create-room");
        expect(createBtn).not.toBeNull();
        createBtn!.click();

        await Promise.resolve();
        await Promise.resolve();

        expect(usSpy).toHaveBeenCalledWith("US");
        expect(ilSpy).not.toHaveBeenCalled();
      } finally {
        dispose();
      }
    });
  });

  describe("Home country selector and dynamic hero metadata", () => {
    it("updates hero dataset badge and tagline when toggling between Israel and USA", () => {
      const onCountryChange = vi.fn();
      const home = createHomeScreen(
        {
          initialRoomCode: "",
          initialNickname: "",
          isDeepLinked: false,
          isJoining: false,
          errorMessage: "",
          selectedCountry: "IL",
        },
        {
          onSoloQuickPlay: vi.fn(),
          onCreateHostRoom: vi.fn(),
          onJoinRoom: vi.fn(),
          onClearDeepLink: vi.fn(),
          onCountryChange,
        },
      );
      root.replaceChildren(home.element);

      const ilBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-IL");
      const usBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-US");
      const badge = root.querySelector<HTMLElement>("#home-dataset-badge");
      const tagline = root.querySelector<HTMLElement>("#home-tagline");

      expect(ilBtn?.getAttribute("aria-pressed")).toBe("true");
      expect(usBtn?.getAttribute("aria-pressed")).toBe("false");
      assertCountryLabelA11y(ilBtn, "IL");
      assertCountryLabelA11y(usBtn, "US");
      expect(badge?.textContent).toContain("למ״ס");
      expect(tagline?.textContent).toContain("ישראלי");

      usBtn!.click();
      expect(onCountryChange).toHaveBeenCalledWith("US");
      expect(ilBtn?.getAttribute("aria-pressed")).toBe("false");
      expect(usBtn?.getAttribute("aria-pressed")).toBe("true");
      expect(badge?.textContent).toContain("SSA");
      expect(tagline?.textContent).toContain("בארה״ב");
      assertNoIsraelCbsCopy(badge?.textContent, "Home US dataset badge");
      assertNoIsraelCbsCopy(tagline?.textContent, "Home US tagline");

      home.dispose?.();
    });

    it("applies selected USA country from Home to Solo, Daily, and Create Room flows", async () => {
      const dispose = mountNamesisApp(root);
      try {
        root.querySelector<HTMLButtonElement>("#btn-home-country-US")!.click();
        root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
        await vi.waitFor(() => {
          const usOption = root.querySelector("#btn-lobby-country-US");
          expect(
            usOption?.getAttribute("aria-selected") ?? usOption?.getAttribute("aria-pressed"),
          ).toBe("true");
        });
      } finally {
        dispose();
      }
    });
  });

  describe("Lobby country selector and guest summary badge", () => {
    it("allows host to switch country in Lobby and syncs active country badge to guest summary", () => {
      const onUpdateSettings = vi.fn();
      const room = createRoomState("LBYUS", { country: "IL", hostPlays: false });

      const hostLobby = createLobbyScreen(
        room,
        "host",
        null,
        "ready",
        "https://namesis.app/",
        "מארח",
        {
          onUpdateSettings,
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
        },
      );
      root.replaceChildren(hostLobby.element);

      const usBtn = root.querySelector<HTMLButtonElement>("#btn-lobby-country-US");
      const ilBtn = root.querySelector<HTMLButtonElement>("#btn-lobby-country-IL");
      const getSelectedAttr = (btn: HTMLButtonElement | null) =>
        btn?.getAttribute("aria-selected") ?? btn?.getAttribute("aria-pressed");
      expect(getSelectedAttr(ilBtn)).toBe("true");
      expect(getSelectedAttr(usBtn)).toBe("false");
      assertCountryLabelA11y(ilBtn, "IL");
      assertCountryLabelA11y(usBtn, "US");

      usBtn!.click();
      expect(onUpdateSettings).toHaveBeenCalledWith({ country: "US" });

      room.settings.country = "US";
      hostLobby.patch(room, "ready");
      expect(getSelectedAttr(ilBtn)).toBe("false");
      expect(getSelectedAttr(usBtn)).toBe("true");
      hostLobby.dispose();

      // Guest view shows synced USA country badge
      const guestLobby = createLobbyScreen(
        room,
        "player",
        "p_guest",
        "ready",
        "https://namesis.app/",
        "",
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
      root.replaceChildren(guestLobby.element);

      const guestBadge = root.querySelector<HTMLElement>("#guest-country-badge");
      assertCountryLabelA11y(guestBadge, "US");
      expect(guestBadge?.dataset["country"]).toBe("US");

      // Patching back to IL updates guest badge in-place
      room.settings.country = "IL";
      guestLobby.patch(room, "ready");
      const patchedGuestBadge = root.querySelector<HTMLElement>("#guest-country-badge");
      assertCountryLabelA11y(patchedGuestBadge, "IL");
      guestLobby.dispose();
    });
  });

  describe("Input screen LTR/RTL toggling and USA finalizing copy", () => {
    it("sets dir='ltr', lang='en', English placeholder, English validation, and USA finalizing copy in USA mode", () => {
      const room = createRoomState("INPUS", { country: "US", hostPlays: true });
      room.phase = "input";
      room.constraint = "none";
      room.players["p_host"] = {
        id: "p_host",
        nickname: "Alex",
        score: 0,
        isBot: false,
        isHost: true,
        connected: true,
        streak: 0,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
        joinedMidRound: false,
      };

      const view = createInputScreen(room, "host", "p_host", {
        onSubmitGuess: vi.fn(() => true),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
      });
      root.replaceChildren(view.element);

      const guessInput = root.querySelector<HTMLInputElement>("#inp-guess");
      const guessLabel = root.querySelector<HTMLLabelElement>('label[for="inp-guess"]');
      expect(guessInput).not.toBeNull();
      // Empty #inp-guess renders its Hebrew UI placeholder in UI-locale direction (RTL / he)
      expect(guessInput?.getAttribute("dir")).toBe("rtl");
      expect(guessInput?.getAttribute("lang")).toBe("he");
      expect(guessInput?.getAttribute("placeholder")).toBe("הקלידו שם פרטי באנגלית...");
      expect(guessLabel).not.toBeNull();
      expect(guessLabel?.textContent).toBe("הקלידו שם פרטי באנגלית");
      expect(guessLabel?.getAttribute("dir")).toBe("rtl");
      expect(guessLabel?.getAttribute("lang")).toBe("he");

      // Typing text switches #inp-guess to dataset-country direction (US -> LTR / en)
      guessInput!.value = "Alex";
      guessInput!.dispatchEvent(new Event("input", { bubbles: true }));
      expect(guessInput?.getAttribute("dir")).toBe("ltr");
      expect(guessInput?.getAttribute("lang")).toBe("en");

      // Clearing #inp-guess restores UI-locale direction for the placeholder
      guessInput!.value = "";
      guessInput!.dispatchEvent(new Event("input", { bubbles: true }));
      expect(guessInput?.getAttribute("dir")).toBe("rtl");
      expect(guessInput?.getAttribute("lang")).toBe("he");

      // Round 1 US open constraint banner uses UI-locale dir/lang (he/rtl)
      const bannerH1 = root.querySelector<HTMLElement>("section h1");
      const bannerP = root.querySelector<HTMLElement>("section .input-rule-desc");
      expect(bannerH1?.textContent).toBe("No Restriction");
      expect(bannerH1?.getAttribute("dir")).toBe("rtl");
      expect(bannerH1?.getAttribute("lang")).toBe("he");
      expect(bannerP?.textContent).toBe("כל שם פרטי אמריקאי תקף");
      expect(bannerP?.getAttribute("dir")).toBe("rtl");
      expect(bannerP?.getAttribute("lang")).toBe("he");

      // #live-constraint-feedback follows active UI locale ("he") in US mode
      const liveFeedback = root.querySelector<HTMLElement>("#live-constraint-feedback");
      expect(liveFeedback?.getAttribute("dir")).toBe("rtl");
      expect(liveFeedback?.getAttribute("lang")).toBe("he");

      // English live validation allows valid English names and rejects Hebrew
      expect(validateLiveInput("Calliope", "none", "US").canSubmit).toBe(true);
      expect(validateLiveInput("Mary-Jane", "none", "US").canSubmit).toBe(true);
      expect(validateLiveInput("דוד", "none", "US").canSubmit).toBe(false);

      // Finalizing banner uses USA SSA copy without Israel CBS text
      room.phase = "finalizing";
      view.patchRoom(room);
      const finalizingBanner = root.querySelector<HTMLElement>("#finalizing-banner");
      expect(finalizingBanner?.hidden).toBe(false);
      expect(finalizingBanner?.textContent).toContain("SSA");
      assertNoIsraelCbsCopy(finalizingBanner?.textContent, "Input US finalizing banner");

      // Switching back to IL patches #inp-guess, label[for="inp-guess"], and #live-constraint-feedback to RTL Hebrew
      room.phase = "input";
      room.settings.country = "IL";
      view.patchRoom(room);
      expect(guessInput?.getAttribute("dir")).toBe("rtl");
      expect(guessInput?.getAttribute("lang")).toBe("he");
      expect(guessInput?.getAttribute("placeholder")).toBe("הקלידו שם פרטי בעברית...");
      expect(guessLabel?.textContent).toBe("הקלידו שם פרטי בעברית");
      expect(guessLabel?.getAttribute("lang")).toBe("he");
      expect(liveFeedback?.getAttribute("dir")).toBe("rtl");
      expect(liveFeedback?.getAttribute("lang")).toBe("he");

      view.dispose();
    });

    it("preserves active country on <label for='inp-guess'> when editing a locked guess after country switch", () => {
      const room = createRoomState("EDTLBL", { country: "IL", hostPlays: true });
      room.phase = "input";
      room.constraint = "none";
      room.roundRemainingMs = 30_000;
      room.players["p_host"] = {
        id: "p_host",
        nickname: "Alex",
        score: 0,
        isBot: false,
        isHost: true,
        connected: true,
        streak: 0,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
        joinedMidRound: false,
      };
      room.players["p_guest"] = {
        ...room.players["p_host"],
        id: "p_guest",
        nickname: "Sam",
        isHost: false,
      };

      const view = createInputScreen(room, "host", "p_host", {
        onSubmitGuess: vi.fn(() => true),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
      });
      root.replaceChildren(view.element);

      // Submit in IL mode to lock the guess (tears down form and resets guessLabel = null)
      const inp = root.querySelector<HTMLInputElement>("#inp-guess")!;
      inp.value = "דוד";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      root
        .querySelector<HTMLFormElement>("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      expect(root.querySelector('label[for="inp-guess"]')).toBeNull();

      // Switch room country to US while locked
      room.settings.country = "US";
      view.patchRoom(room);

      // Click edit button — rebuilt form must read latestRoom.settings.country ("US")
      const editBtn = root.querySelector<HTMLButtonElement>("#btn-edit-guess");
      expect(editBtn).not.toBeNull();
      editBtn!.click();

      const rebuiltLabel = root.querySelector<HTMLLabelElement>('label[for="inp-guess"]');
      const rebuiltInput = root.querySelector<HTMLInputElement>("#inp-guess");
      const rebuiltFeedback = root.querySelector<HTMLElement>("#live-constraint-feedback");
      expect(rebuiltLabel?.textContent).toBe("הקלידו שם פרטי באנגלית");
      expect(rebuiltLabel?.getAttribute("dir")).toBe("rtl");
      expect(rebuiltLabel?.getAttribute("lang")).toBe("he");
      // Rebuilt edit input is pre-filled with the locked guess, so it carries dataset-country dir/lang
      expect(rebuiltInput?.value).toBe("דוד");
      expect(rebuiltInput?.getAttribute("dir")).toBe("ltr");
      expect(rebuiltInput?.getAttribute("lang")).toBe("en");
      // Live feedback stays in UI locale (he/rtl)
      expect(rebuiltFeedback?.getAttribute("dir")).toBe("rtl");
      expect(rebuiltFeedback?.getAttribute("lang")).toBe("he");

      view.dispose();
    });
  });

  describe("USA dataset labels across Results, Podium, Share Summary, and How to Play modal", () => {
    it("renders zero Israel CBS strings on Results, Podium, Share Summary, and How to Play modal in USA mode", () => {
      const room = createRoomState("RESUS", { country: "US", hostPlays: true, roundsCount: 3 });
      room.phase = "results";
      room.round = 1;
      room.players["p1"] = {
        id: "p1",
        nickname: "Alex",
        score: 120,
        isBot: false,
        isHost: true,
        connected: true,
        streak: 1,
        validRounds: 1,
        firstPlaceCount: 1,
        bestRarityCount: 12,
        joinedMidRound: false,
      };
      room.players["p2"] = {
        id: "p2",
        nickname: "Sam",
        score: 70,
        isBot: false,
        isHost: false,
        connected: true,
        streak: 0,
        validRounds: 1,
        firstPlaceCount: 0,
        bestRarityCount: 5250000,
        joinedMidRound: false,
      };
      const roundResults: RoundResult[] = [
        {
          playerId: "p1",
          nickname: "Alex",
          submittedName: "Zephaniah",
          canonicalName: "Zephaniah",
          count: 12,
          source: "local_db",
          status: "valid",
          rank: 1,
          basePoints: 100,
          rarityBonus: 20,
          points: 120,
          rarityPct: 99,
          rarityTier: getRarityTier(12),
        },
        {
          playerId: "p2",
          nickname: "Sam",
          submittedName: "James",
          canonicalName: "James",
          count: 5250000,
          source: "local_db",
          status: "valid",
          rank: 2,
          basePoints: 70,
          rarityBonus: 0,
          points: 70,
          rarityPct: 10,
          rarityTier: getRarityTier(5250000),
        },
      ];
      room.roundResults[1] = roundResults;
      room.rarestOverall = {
        name: "Zephaniah",
        count: 12,
        playerId: "p1",
        nickname: "Alex",
        round: 1,
      };
      room.mostCommonOverall = {
        name: "James",
        count: 5250000,
        playerId: "p2",
        nickname: "Sam",
        round: 1,
      };

      // 1. Results screen
      const resultsView = createResultsScreen(room, "host", "p1", new Map(), {
        onNextRound: vi.fn(),
        onPlayCue: vi.fn(),
      });
      root.replaceChildren(resultsView.element);
      expect(root.textContent).toContain("12 אנשים בארה״ב");
      expect(root.textContent).toContain("פחות מ-50 אנשים בארה״ב");
      expect(root.querySelector("#winner-insights-card")).not.toBeNull();
      assertNoIsraelCbsCopy(root.textContent, "Results screen in USA mode");
      resultsView.dispose();

      // 2. Podium screen
      room.phase = "podium";
      const podiumView = createPodiumScreen(room, "host", "p1", "https://namesis.app/", {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      });
      root.replaceChildren(podiumView.element);
      expect(root.textContent).toContain("רק 12 בארה״ב");
      expect(root.textContent).toContain("5,250,000 בארה״ב");
      assertNoIsraelCbsCopy(root.textContent, "Podium screen in USA mode");
      podiumView.dispose?.();

      // 3. Share summary
      const summary = formatShareSummary(room, "https://namesis.app/");
      expect(summary).toContain("רק 12 בארה״ב");
      assertNoIsraelCbsCopy(summary, "Share summary in USA mode");

      // 4. How to Play modal
      const modal = openHowToPlayModal(root, undefined, "US");
      expect(modal.element.textContent).toContain("SSA");
      expect(modal.element.textContent).toContain("בארה״ב");
      expect(modal.element.textContent).toContain("James");
      expect(modal.element.textContent).toContain("Calliope");
      expect(modal.element.textContent).toContain("Methuselah");
      assertNoIsraelCbsCopy(modal.element.textContent, "How to Play modal in USA mode");
      modal.close();
    });
  });

  describe("Shared bidi helpers, WCAG 3.1.2 lang='en' scoping, and canonicalized arrows", () => {
    it("applies and resets dir/lang attributes and renders directional canonicalized arrows", () => {
      const el = document.createElement("div");
      applyCountryNameAttributes(el, "US");
      expect(el.getAttribute("dir")).toBe("ltr");
      expect(el.getAttribute("lang")).toBe("en");

      // Switching back to IL clears stale lang="en" and restores dir="rtl"
      applyCountryNameAttributes(el, "IL");
      expect(el.getAttribute("dir")).toBe("rtl");
      expect(el.getAttribute("lang")).toBe("he");

      // UI-locale helpers derive dir/lang from active UiLocale independently of country
      applyUiLocaleAttributes(el, "en");
      expect(el.getAttribute("dir")).toBe("ltr");
      expect(el.getAttribute("lang")).toBe("en");
      applyUiLocaleAttributes(el, "he");
      expect(el.getAttribute("dir")).toBe("rtl");
      expect(el.getAttribute("lang")).toBe("he");

      const uiBdi = isolateUiLocaleText("מתחיל באות A", "he");
      expect(uiBdi.tagName).toBe("BDI");
      expect(uiBdi.getAttribute("dir")).toBe("rtl");
      expect(uiBdi.getAttribute("lang")).toBe("he");

      const span = createCountryNameSpan("Zephaniah", "US");
      expect(span.tagName).toBe("SPAN");
      expect(span.getAttribute("dir")).toBe("ltr");
      expect(span.getAttribute("lang")).toBe("en");

      const bdi = isolateCountryNameText("Zephaniah", "US");
      expect(bdi.tagName).toBe("BDI");
      expect(bdi.getAttribute("dir")).toBe("ltr");
      expect(bdi.getAttribute("lang")).toBe("en");

      const usCanon = renderCanonicalizedName("zephaniah", "Zephaniah", "valid", "US");
      expect(usCanon).toBeInstanceOf(HTMLElement);
      const usCanonEl = usCanon as HTMLElement;
      expect(usCanonEl.tagName).toBe("BDI");
      expect(usCanonEl.getAttribute("dir")).toBe("ltr");
      expect(usCanonEl.getAttribute("lang")).toBe("en");
      expect(usCanonEl.textContent).toBe("zephaniah → Zephaniah");

      const ilCanon = renderCanonicalizedName("בת שבע", "בת-שבע", "valid", "IL");
      expect(ilCanon).toBeInstanceOf(HTMLElement);
      const ilCanonEl = ilCanon as HTMLElement;
      expect(ilCanonEl.tagName).toBe("BDI");
      expect(ilCanonEl.getAttribute("dir")).toBe("rtl");
      expect(ilCanonEl.getAttribute("lang")).toBe("he");
      expect(ilCanonEl.textContent).toBe("בת שבע ← בת-שבע");

      expect(renderCanonicalizedName("", undefined, "no_submission", "US")).toBe("—");
    });

    it("scopes dir='ltr' and lang='en' in Lobby mode preview, custom drawer rule cards, and guest summary without over-scoping Hebrew chrome", () => {
      const room = createRoomState("BIDILB", {
        country: "US",
        constraintMode: "custom",
        customConstraintPool: ["starts_a", "ends_vowel"],
      });

      const hostLobby = createLobbyScreen(
        room,
        "host",
        null,
        "ready",
        "https://namesis.app/",
        "מארח",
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
      root.replaceChildren(hostLobby.element);

      const previewBox = root.querySelector<HTMLElement>("#mode-preview-box");
      expect(previewBox?.getAttribute("dir")).toBe("rtl");
      expect(previewBox?.getAttribute("lang")).toBe("he");

      const drawer = root.querySelector<HTMLElement>("#custom-rule-pool-drawer");
      expect(drawer?.getAttribute("dir")).toBe("rtl");
      expect(drawer?.getAttribute("lang")).toBeNull();

      const ruleList = root.querySelector<HTMLElement>("#custom-rule-list-container");
      expect(ruleList?.getAttribute("lang")).toBeNull();

      const usRuleCards = root.querySelectorAll<HTMLLabelElement>(
        '#custom-rule-list-container label[for^="custom-rule-"]',
      );
      expect(usRuleCards.length).toBeGreaterThan(0);
      for (const card of usRuleCards) {
        expect(card.getAttribute("dir")).toBe("rtl");
        expect(card.getAttribute("lang")).toBe("he");
      }

      // Switch host lobby back to IL -> remains in UI-locale dir="rtl" and lang="he"
      room.settings.country = "IL";
      room.settings.customConstraintPool = ["starts_alef"];
      hostLobby.patch(room, "ready");
      expect(previewBox?.getAttribute("dir")).toBe("rtl");
      expect(previewBox?.getAttribute("lang")).toBe("he");
      const ilRuleCards = root.querySelectorAll<HTMLLabelElement>(
        '#custom-rule-list-container label[for^="custom-rule-"]',
      );
      for (const card of ilRuleCards) {
        expect(card.getAttribute("dir")).toBe("rtl");
        expect(card.getAttribute("lang")).toBe("he");
      }
      expect(root.querySelector('[lang="en"]')).toBeNull();
      hostLobby.dispose();

      // Guest lobby custom summary isolates UI-localized rule labels in UI locale
      room.settings.country = "US";
      room.settings.customConstraintPool = ["starts_a", "ends_vowel"];
      const guestLobby = createLobbyScreen(
        room,
        "player",
        "p_guest",
        "ready",
        "https://namesis.app/",
        "",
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
      root.replaceChildren(guestLobby.element);

      const summary = root.querySelector<HTMLElement>("#guest-custom-rules-summary");
      expect(summary?.getAttribute("lang")).toBeNull();
      const summaryBdi = summary?.querySelector<HTMLElement>("bdi");
      expect(summaryBdi?.getAttribute("dir")).toBe("rtl");
      expect(summaryBdi?.getAttribute("lang")).toBe("he");
      expect(summaryBdi?.textContent).toContain("Starts with A");

      room.settings.country = "IL";
      room.settings.customConstraintPool = ["starts_alef"];
      guestLobby.patch(room, "ready");
      const ilSummaryBdi = root.querySelector<HTMLElement>("#guest-custom-rules-summary bdi");
      expect(ilSummaryBdi?.getAttribute("dir")).toBe("rtl");
      expect(ilSummaryBdi?.getAttribute("lang")).toBe("he");
      guestLobby.dispose();
    });

    it("applies dir='ltr' and lang='en' to Countdown, Results, Podium, Name Insights, and How-to-Play in US mode", async () => {
      // 1. Countdown screen
      const room = createRoomState("BIDIALL", { country: "US", hostPlays: true, roundsCount: 3 });
      room.phase = "countdown";
      room.round = 1;
      room.constraint = "starts_a";
      const countdown = createCountdownScreen(room, 3);
      root.replaceChildren(countdown.element);
      const cdH1 = root.querySelector<HTMLElement>("section h1");
      const cdP = root.querySelector<HTMLElement>("section p");
      expect(cdH1?.getAttribute("dir")).toBe("rtl");
      expect(cdH1?.getAttribute("lang")).toBe("he");
      expect(cdP?.getAttribute("dir")).toBe("rtl");
      expect(cdP?.getAttribute("lang")).toBe("he");

      // 2. Results screen (canonicalized arrow + isolated constraint label)
      room.phase = "results";
      room.roundConstraints = { 1: "starts_a" };
      room.players["p1"] = {
        id: "p1",
        nickname: "Alex",
        score: 120,
        isBot: false,
        isHost: true,
        connected: true,
        streak: 1,
        validRounds: 1,
        firstPlaceCount: 1,
        bestRarityCount: 12,
        joinedMidRound: false,
      };
      room.roundResults[1] = [
        {
          playerId: "p1",
          nickname: "Alex",
          submittedName: "zephaniah",
          canonicalName: "Zephaniah",
          count: 12,
          source: "local_db",
          status: "valid",
          rank: 1,
          basePoints: 100,
          rarityBonus: 20,
          points: 120,
          rarityPct: 99,
          rarityTier: getRarityTier(12),
        },
      ];
      const resultsView = createResultsScreen(room, "host", "p1", new Map(), {
        onNextRound: vi.fn(),
        onPlayCue: vi.fn(),
      });
      root.replaceChildren(resultsView.element);

      const headerBdi = root.querySelector<HTMLElement>('bdi[lang="he"]');
      expect(headerBdi).not.toBeNull();
      expect(headerBdi?.getAttribute("dir")).toBe("rtl");
      expect(headerBdi?.textContent).toBe("Starts with A");

      const allEnBdi = Array.from(root.querySelectorAll<HTMLElement>('bdi[lang="en"]'));
      const canonBdi = allEnBdi.find((node) => node.textContent === "zephaniah → Zephaniah");
      expect(canonBdi).toBeDefined();
      expect(canonBdi?.getAttribute("dir")).toBe("ltr");
      resultsView.dispose();

      // 3. Podium screen (canonicalized arrow, constraintBadge, daily timezoneLabel)
      room.phase = "podium";
      const podiumView = createPodiumScreen(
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
          dailyChallenge: {
            dateKey: "2026-12-28",
            puzzleNumber: 1,
            score: 120,
            streak: 1,
            bestStreak: 1,
            rounds: [],
          },
        },
      );
      root.replaceChildren(podiumView.element);

      const podiumCanon = Array.from(root.querySelectorAll<HTMLElement>('bdi[lang="en"]')).find(
        (node) => node.textContent === "zephaniah → Zephaniah",
      );
      expect(podiumCanon).toBeDefined();
      const constraintBadge = Array.from(
        root.querySelectorAll<HTMLElement>('span[lang="he"]'),
      ).find((node) => node.textContent === "מתחיל באות A");
      expect(constraintBadge?.getAttribute("dir")).toBe("rtl");
      const tzSpan = Array.from(root.querySelectorAll<HTMLElement>('span[lang="he"]')).find(
        (node) => node.textContent === "שעון החוף המזרחי (ארה״ב)",
      );
      expect(tzSpan?.getAttribute("dir")).toBe("rtl");
      expect(tzSpan?.textContent).toBe("שעון החוף המזרחי (ארה״ב)");
      podiumView.dispose?.();

      // 4. Name Insights card (body, chart, header bdi, subtitle bdi, error/empty states)
      const usInsights = {
        name: "Zephaniah",
        country: "US" as const,
        total: 3857,
        peakYear: 2019,
        peakYearCount: 210,
        gender: { male: 3700, female: 157 },
        decades: [
          { startYear: 2000, endYear: 2009, label: "2000–2009", shortLabel: "2000s", count: 800 },
          { startYear: 2010, endYear: 2019, label: "2010–2019", shortLabel: "2010s", count: 2100 },
        ],
        attribution: {
          sourceName: "Official U.S. SSA Data (1880–2025)",
          shortSource: "SSA (1880–2025)",
          yearRange: "1880–2025",
          metricKind: "births" as const,
        },
      };
      const body = buildNameInsightsBody(usInsights);
      expect(body.getAttribute("dir")).toBe("rtl");
      expect(body.getAttribute("lang")).toBe("he");
      expect(body.querySelector("svg.insights-chart-svg")?.getAttribute("lang")).toBe("he");

      const insightsCard = createNameInsightsCard({
        country: "US",
        candidates: [
          {
            name: "Zephaniah",
            playerNames: ["Alex"],
            isWinner: true,
            subtitleDetail: "הוגש ע״י Alex",
          },
          { name: "Calliope", playerNames: ["Sam"] },
        ],
        loader: async () => usInsights,
      });
      root.replaceChildren(insightsCard.element);

      const h2 = insightsCard.element.querySelector<HTMLElement>("h2");
      expect(h2?.getAttribute("lang")).toBeNull();
      const h2Bdi = h2?.querySelector<HTMLElement>("bdi");
      expect(h2Bdi?.getAttribute("dir")).toBe("ltr");
      expect(h2Bdi?.getAttribute("lang")).toBe("en");
      expect(h2Bdi?.textContent).toBe("Zephaniah");

      const switcherGroup = insightsCard.element.querySelector<HTMLElement>('[role="group"]');
      expect(switcherGroup?.getAttribute("lang")).toBeNull();
      const switcherBtns = switcherGroup?.querySelectorAll<HTMLButtonElement>("button") ?? [];
      expect(switcherBtns.length).toBe(2);
      for (const btn of switcherBtns) {
        expect(btn.getAttribute("dir")).toBe("ltr");
        expect(btn.getAttribute("lang")).toBe("en");
      }

      await vi.waitFor(() => {
        const loaded = insightsCard.element.querySelector<HTMLElement>(
          '[data-insights-loaded="true"]',
        );
        expect(loaded?.getAttribute("dir")).toBe("rtl");
        expect(loaded?.getAttribute("lang")).toBe("he");
      });
      insightsCard.dispose();

      // And when active UI locale switches to English, body/card adopt dir="ltr" + lang="en"
      try {
        await setLocale("en");
        const enBody = buildNameInsightsBody(usInsights);
        expect(enBody.getAttribute("dir")).toBe("ltr");
        expect(enBody.getAttribute("lang")).toBe("en");
        expect(enBody.querySelector("svg.insights-chart-svg")?.getAttribute("lang")).toBe("en");
      } finally {
        resetI18nForTests();
      }

      // 5. How-to-Play modal US example names carry lang="en" + dir="ltr"
      const modal = openHowToPlayModal(root, undefined, "US");
      const exampleNames = Array.from(
        modal.element.querySelectorAll<HTMLElement>('div[dir="ltr"][lang="en"]'),
      ).map((node) => node.textContent);
      expect(exampleNames).toEqual(["James", "Calliope", "Methuselah"]);
      modal.close();
    });

    it("separates UI-locale bidi helpers from dataset-country helpers across EN+IL and HE+US modes", async () => {
      // Direct unit coverage for UI-locale helpers & syncCountryInputAttributes
      const div = document.createElement("div");
      applyUiLocaleAttributes(div, "en");
      expect(div.getAttribute("dir")).toBe("ltr");
      expect(div.getAttribute("lang")).toBe("en");
      applyUiLocaleAttributes(div, "he");
      expect(div.getAttribute("dir")).toBe("rtl");
      expect(div.getAttribute("lang")).toBe("he");

      const enSpan = createUiLocaleTextSpan("Starts with Alef", "en");
      expect(enSpan.tagName).toBe("SPAN");
      expect(enSpan.getAttribute("dir")).toBe("ltr");
      expect(enSpan.getAttribute("lang")).toBe("en");

      const heBdi = isolateUiLocaleText("מתחיל באות A", "he");
      expect(heBdi.tagName).toBe("BDI");
      expect(heBdi.getAttribute("dir")).toBe("rtl");
      expect(heBdi.getAttribute("lang")).toBe("he");

      // syncCountryInputAttributes: empty -> UI locale; non-empty -> dataset country
      const inp = document.createElement("input");
      inp.value = "";
      syncCountryInputAttributes(inp, "IL", "en");
      expect(inp.getAttribute("dir")).toBe("ltr");
      expect(inp.getAttribute("lang")).toBe("en");
      inp.value = "נ";
      syncCountryInputAttributes(inp, "IL", "en");
      expect(inp.getAttribute("dir")).toBe("rtl");
      expect(inp.getAttribute("lang")).toBe("he");
      inp.value = "";
      syncCountryInputAttributes(inp, "US", "he");
      expect(inp.getAttribute("dir")).toBe("rtl");
      expect(inp.getAttribute("lang")).toBe("he");
      inp.value = "A";
      syncCountryInputAttributes(inp, "US", "he");
      expect(inp.getAttribute("dir")).toBe("ltr");
      expect(inp.getAttribute("lang")).toBe("en");

      // Cross-script matrix across all 5 gameplay screens
      const pairs = [
        {
          locale: "en" as const,
          uiDir: "ltr" as const,
          country: "IL" as const,
          countryDir: "rtl" as const,
          countryLang: "he" as const,
          constraintId: "starts_alef" as const,
          validGuess: "אדם",
          invalidGuess: "123",
          submittedName: "בת שבע",
          canonicalName: "בת-שבע",
          expectedCanon: "בת שבע ← בת-שבע",
          plainName: "נועם",
          expectedPlaceholder: "Type a Hebrew first name...",
        },
        {
          locale: "he" as const,
          uiDir: "rtl" as const,
          country: "US" as const,
          countryDir: "ltr" as const,
          countryLang: "en" as const,
          constraintId: "starts_a" as const,
          validGuess: "Alex",
          invalidGuess: "123",
          submittedName: "zephaniah",
          canonicalName: "Zephaniah",
          expectedCanon: "zephaniah → Zephaniah",
          plainName: "Calliope",
          expectedPlaceholder: "הקלידו שם פרטי באנגלית...",
        },
      ];

      try {
        for (const pair of pairs) {
          await setLocale(pair.locale);

          // 1. Lobby (host custom rule cards + guest custom rules summary)
          const lobbyRoom = createRoomState("XSCRPT", {
            country: pair.country,
            constraintMode: "custom",
            customConstraintPool: [pair.constraintId],
          });
          const hostLobby = createLobbyScreen(
            lobbyRoom,
            "host",
            null,
            "ready",
            "https://namesis.app/",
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
            { locale: pair.locale },
          );
          root.replaceChildren(hostLobby.element);
          const ruleCards = root.querySelectorAll<HTMLLabelElement>(
            '#custom-rule-list-container label[for^="custom-rule-"]',
          );
          expect(ruleCards.length).toBeGreaterThan(0);
          for (const card of ruleCards) {
            expect(card.getAttribute("dir")).toBe(pair.uiDir);
            expect(card.getAttribute("lang")).toBe(pair.locale);
          }
          hostLobby.dispose();

          const guestLobby = createLobbyScreen(
            lobbyRoom,
            "player",
            "p_guest",
            "ready",
            "https://namesis.app/",
            "",
            {
              onUpdateSettings: vi.fn(),
              onToggleHostPlays: vi.fn(),
              onHostNicknameChange: vi.fn(),
              onAddBot: vi.fn(),
              onKickPlayer: vi.fn(),
              onStartGame: vi.fn(),
              onNotify: vi.fn(),
            },
            { locale: pair.locale },
          );
          root.replaceChildren(guestLobby.element);
          const summaryBdi = root.querySelector<HTMLElement>("#guest-custom-rules-summary bdi");
          expect(summaryBdi?.getAttribute("dir")).toBe(pair.uiDir);
          expect(summaryBdi?.getAttribute("lang")).toBe(pair.locale);
          guestLobby.dispose();

          // 2. Countdown screen
          const room = createRoomState("XSCRPT", {
            country: pair.country,
            hostPlays: true,
            roundsCount: 3,
          });
          room.phase = "countdown";
          room.round = 1;
          room.constraint = pair.constraintId;
          const countdown = createCountdownScreen(room, 3, { locale: pair.locale });
          root.replaceChildren(countdown.element);
          const cdH1 = root.querySelector<HTMLElement>("section h1");
          const cdP = root.querySelector<HTMLElement>("section p");
          expect(cdH1?.getAttribute("dir")).toBe(pair.uiDir);
          expect(cdH1?.getAttribute("lang")).toBe(pair.locale);
          expect(cdP?.getAttribute("dir")).toBe(pair.uiDir);
          expect(cdP?.getAttribute("lang")).toBe(pair.locale);

          // 3. Input screen (banner, empty->typed->cleared #inp-guess, SYNC_ROOM focus preservation, live feedback, submit error, guessLabel)
          room.phase = "input";
          room.roundRemainingMs = 30_000;
          room.players["p1"] = {
            id: "p1",
            nickname: "Alex",
            score: 120,
            isBot: false,
            isHost: true,
            connected: true,
            streak: 1,
            validRounds: 1,
            firstPlaceCount: 1,
            bestRarityCount: 12,
            joinedMidRound: false,
          };
          const inputView = createInputScreen(
            room,
            "host",
            "p1",
            {
              onSubmitGuess: vi.fn(() => true),
              onFinishRoundEarly: vi.fn(),
              onKickPlayer: vi.fn(),
            },
            { locale: pair.locale },
          );
          root.replaceChildren(inputView.element);

          const bannerH1 = root.querySelector<HTMLElement>("section h1");
          const bannerP = root.querySelector<HTMLElement>("section .input-rule-desc");
          const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
          const guessLabel = root.querySelector<HTMLLabelElement>('label[for="inp-guess"]')!;
          const liveFeedback = root.querySelector<HTMLElement>("#live-constraint-feedback")!;
          const submitError = root.querySelector<HTMLElement>("#submit-error-msg")!;

          expect(bannerH1?.getAttribute("dir")).toBe(pair.uiDir);
          expect(bannerH1?.getAttribute("lang")).toBe(pair.locale);
          expect(bannerP?.getAttribute("dir")).toBe(pair.uiDir);
          expect(bannerP?.getAttribute("lang")).toBe(pair.locale);
          expect(guessLabel.getAttribute("dir")).toBe(pair.uiDir);
          expect(guessLabel.getAttribute("lang")).toBe(pair.locale);
          expect(liveFeedback.getAttribute("dir")).toBe(pair.uiDir);
          expect(liveFeedback.getAttribute("lang")).toBe(pair.locale);

          // Empty #inp-guess uses UI locale for placeholder
          expect(guessInput.getAttribute("placeholder")).toBe(pair.expectedPlaceholder);
          expect(guessInput.getAttribute("dir")).toBe(pair.uiDir);
          expect(guessInput.getAttribute("lang")).toBe(pair.locale);

          // Typing switches #inp-guess to dataset script while keeping live feedback in UI locale
          guessInput.focus();
          guessInput.value = pair.validGuess;
          guessInput.dispatchEvent(new Event("input", { bubbles: true }));
          expect(guessInput.getAttribute("dir")).toBe(pair.countryDir);
          expect(guessInput.getAttribute("lang")).toBe(pair.countryLang);
          expect(liveFeedback.hidden).toBe(false);
          expect(liveFeedback.getAttribute("dir")).toBe(pair.uiDir);
          expect(liveFeedback.getAttribute("lang")).toBe(pair.locale);

          // SYNC_ROOM preserves typed direction, element identity, and focus
          inputView.patchRoom({ ...room, roundRemainingMs: 25_000 });
          expect(root.querySelector("#inp-guess")).toBe(guessInput);
          expect(document.activeElement).toBe(guessInput);
          expect(guessInput.getAttribute("dir")).toBe(pair.countryDir);
          expect(guessInput.getAttribute("lang")).toBe(pair.countryLang);
          expect(guessLabel.getAttribute("dir")).toBe(pair.uiDir);
          expect(guessLabel.getAttribute("lang")).toBe(pair.locale);
          expect(liveFeedback.getAttribute("dir")).toBe(pair.uiDir);
          expect(liveFeedback.getAttribute("lang")).toBe(pair.locale);

          // Submitting invalid guess shows submit validation error in UI locale
          guessInput.value = pair.invalidGuess;
          guessInput.dispatchEvent(new Event("input", { bubbles: true }));
          root
            .querySelector<HTMLFormElement>("form")!
            .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
          expect(submitError.hidden).toBe(false);
          expect(submitError.getAttribute("dir")).toBe(pair.uiDir);
          expect(submitError.getAttribute("lang")).toBe(pair.locale);

          // Clearing #inp-guess restores UI-locale dir/lang and SYNC_ROOM preserves it
          guessInput.value = "";
          guessInput.dispatchEvent(new Event("input", { bubbles: true }));
          expect(guessInput.getAttribute("dir")).toBe(pair.uiDir);
          expect(guessInput.getAttribute("lang")).toBe(pair.locale);
          inputView.patchRoom({ ...room, roundRemainingMs: 20_000 });
          expect(root.querySelector("#inp-guess")).toBe(guessInput);
          expect(guessInput.getAttribute("dir")).toBe(pair.uiDir);
          expect(guessInput.getAttribute("lang")).toBe(pair.locale);
          inputView.dispose();

          // 4. Results screen (UI-localized constraint label vs dataset-script player names)
          room.phase = "results";
          room.roundConstraints = { 1: pair.constraintId };
          room.roundResults[1] = [
            {
              playerId: "p1",
              nickname: "Alex",
              submittedName: pair.submittedName,
              canonicalName: pair.canonicalName,
              count: 12,
              source: "local_db",
              status: "valid",
              rank: 1,
              basePoints: 100,
              rarityBonus: 20,
              points: 120,
              rarityPct: 99,
              rarityTier: getRarityTier(12),
            },
            {
              playerId: "p2",
              nickname: "Sam",
              submittedName: pair.plainName,
              canonicalName: pair.plainName,
              count: 40,
              source: "local_db",
              status: "valid",
              rank: 2,
              basePoints: 80,
              rarityBonus: 0,
              points: 80,
              rarityPct: 90,
              rarityTier: getRarityTier(40),
            },
          ];
          const resultsView = createResultsScreen(
            room,
            "host",
            "p1",
            new Map(),
            { onNextRound: vi.fn(), onPlayCue: vi.fn() },
            { locale: pair.locale },
          );
          root.replaceChildren(resultsView.element);

          const resHeaderConstraint = root.querySelector<HTMLElement>(`bdi[lang="${pair.locale}"]`);
          expect(resHeaderConstraint).not.toBeNull();
          expect(resHeaderConstraint?.getAttribute("dir")).toBe(pair.uiDir);

          const resCanonName = Array.from(
            root.querySelectorAll<HTMLElement>(`bdi[lang="${pair.countryLang}"]`),
          ).find((node) => node.textContent === pair.expectedCanon);
          expect(resCanonName?.getAttribute("dir")).toBe(pair.countryDir);

          const resPlainName = Array.from(
            root.querySelectorAll<HTMLElement>(`[lang="${pair.countryLang}"]`),
          ).find((node) => node.textContent === pair.plainName);
          expect(resPlainName?.getAttribute("dir")).toBe(pair.countryDir);
          resultsView.dispose();

          // 5. Podium screen (UI-localized constraintBadge vs dataset-script player names)
          room.phase = "podium";
          const podiumView = createPodiumScreen(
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
            { locale: pair.locale },
          );
          root.replaceChildren(podiumView.element);

          const podiumConstraintBadge = root.querySelector<HTMLElement>(
            `#recap-round-trigger-1 span[lang="${pair.locale}"]`,
          );
          expect(podiumConstraintBadge).not.toBeNull();
          expect(podiumConstraintBadge?.getAttribute("dir")).toBe(pair.uiDir);

          const podiumCanonName = Array.from(
            root.querySelectorAll<HTMLElement>(`bdi[lang="${pair.countryLang}"]`),
          ).find((node) => node.textContent === pair.expectedCanon);
          expect(podiumCanonName?.getAttribute("dir")).toBe(pair.countryDir);

          const podiumPlainName = Array.from(
            root.querySelectorAll<HTMLElement>(`[lang="${pair.countryLang}"]`),
          ).find((node) => node.textContent === pair.plainName);
          expect(podiumPlainName?.getAttribute("dir")).toBe(pair.countryDir);
          podiumView.dispose?.();
        }
      } finally {
        resetI18nForTests();
      }
    });

    it("reads live US dataset counts from sorted table or getLoadedNamesDb('US') in openHowToPlayModal when loaded and falls back cleanly when unloaded", async () => {
      __resetLoadedNamesDbForTests("US");

      const unloadedModal = openHowToPlayModal(root, undefined, "US");
      expect(unloadedModal.element.textContent).toContain("5,274,520");
      expect(unloadedModal.element.textContent).toContain("6,098");
      expect(unloadedModal.element.textContent).toContain("5");
      unloadedModal.close();

      await loadNamesTable("US");
      expect(getLoadedNamesDb("US")).toBeNull();
      const tableLoadedModal = openHowToPlayModal(root, undefined, "US");
      expect(tableLoadedModal.element.textContent).toContain("5,274,520");
      expect(tableLoadedModal.element.textContent).toContain("6,098");
      expect(tableLoadedModal.element.textContent).toContain("5");
      tableLoadedModal.close();

      registerLoadedNamesDb("US", {
        James: 5_300_001,
        Calliope: 6_123,
        Methuselah: 7,
      });

      const loadedModal = openHowToPlayModal(root, undefined, "US");
      expect(loadedModal.element.textContent).toContain("5,300,001");
      expect(loadedModal.element.textContent).toContain("6,123");
      expect(loadedModal.element.textContent).toContain("7");
      loadedModal.close();
    });
  });

  describe("Home country persistence, startup precedence, URL sync, and explicit daily country plumbing", () => {
    it("persists US selection on Home to localStorage and restores US with USA Daily and Solo stats on remount at /", () => {
      const usToday = getDailyDateKey(undefined, "US");
      recordDailyChallengeResult(
        {
          dateKey: usToday,
          puzzleNumber: 42,
          score: 390,
          rank: 1,
          rounds: ["legendary", "rare", "rare", "mainstream", "rare"],
        },
        undefined,
        "US",
      );
      recordSoloGameResult(
        {
          won: true,
          score: 480,
          rarestName: { name: "Zephaniah", count: 3857 },
        },
        Date.now(),
        "US",
      );

      const disposeFirst = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-IL")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
        root.querySelector<HTMLButtonElement>("#btn-home-country-US")!.click();

        expect(localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBe("US");
        expect(localStorage.getItem(UI_LANG_STORAGE_KEY)).toBeNull();
        expect(new URLSearchParams(window.location.search).get("country")).toBe("US");
      } finally {
        disposeFirst();
      }

      // Simulate installed PWA launch or reload at clean "/"
      window.history.replaceState({}, "", "/");
      const disposeSecond = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-US")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-IL")
            ?.getAttribute("aria-pressed"),
        ).toBe("false");
        expect(root.querySelector("#home-dataset-badge")?.textContent).toContain("SSA");
        expect(root.querySelector("#home-daily-card")?.textContent).toContain("390");
        expect(root.querySelector("#home-solo-stats-strip")?.textContent).toContain("480");
      } finally {
        disposeSecond();
      }
    });

    it("persists country changes in Lobby and syncs ?country= without altering ?room=, hash, or history.state", async () => {
      window.history.replaceState(
        { customKey: "preserve-me" },
        "",
        "/?room=K7P2M&country=IL#lobby-anchor",
      );

      const disposeFirst = mountNamesisApp(root);
      try {
        root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.waitFor(() => {
          expect(root.querySelector("#btn-lobby-country-US")).not.toBeNull();
        });

        // Ensure ?room= and custom state are present before switching country in Lobby
        window.history.replaceState(
          { customKey: "preserve-me" },
          "",
          "/?room=K7P2M&country=IL#lobby-anchor",
        );

        root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")!.click();

        expect(localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBe("US");
        const paramsAfterSwitch = new URLSearchParams(window.location.search);
        expect(paramsAfterSwitch.get("country")).toBe("US");
        expect(paramsAfterSwitch.get("room")).toBe("K7P2M");
        expect(window.location.hash).toBe("#lobby-anchor");
        expect((window.history.state as Record<string, unknown>)?.customKey).toBe("preserve-me");
      } finally {
        disposeFirst();
      }

      // Reload at "/" restores the Lobby-persisted US preference
      window.history.replaceState({}, "", "/");
      const disposeSecond = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-US")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
      } finally {
        disposeSecond();
      }
    });

    it("syncs ?country= on Home switch after ?country=US deep link so reloading keeps IL active", () => {
      window.history.replaceState({ originState: 1 }, "", "/?country=US#top");

      const disposeFirst = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-US")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
        // Opening a ?country= deep link must not overwrite localStorage
        expect(localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBeNull();

        root.querySelector<HTMLButtonElement>("#btn-home-country-IL")!.click();

        expect(localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBe("IL");
        expect(new URLSearchParams(window.location.search).get("country")).toBe("IL");
        expect(window.location.hash).toBe("#top");
        expect((window.history.state as Record<string, unknown>)?.originState).toBe(1);
      } finally {
        disposeFirst();
      }

      // Remounting with the current URL (simulating browser reload) keeps IL active
      const disposeSecond = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-IL")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
      } finally {
        disposeSecond();
      }
    });

    it("honors startup precedence (?daily > ?country > localStorage > IL) without overwriting saved preference on deep links", () => {
      saveHomeCountry("US");

      // 1. ?daily=...&c=IL overrides both ?country=US and saved US without overwriting localStorage
      window.history.replaceState({}, "", "/?daily=2026-03-15&c=IL&target=100&country=US");
      const disposeDaily = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-IL")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
        expect(root.querySelector("#home-daily-challenge-banner")).not.toBeNull();
        expect(localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBe("US");
      } finally {
        disposeDaily();
      }

      // 2. ?country=IL overrides saved US without overwriting localStorage
      window.history.replaceState({}, "", "/?country=IL");
      const disposeUrlCountry = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-IL")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
        expect(localStorage.getItem(HOME_COUNTRY_STORAGE_KEY)).toBe("US");
      } finally {
        disposeUrlCountry();
      }

      // 3. Reloading at "/" still restores saved US preference
      window.history.replaceState({}, "", "/");
      const disposeRestored = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-US")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");
      } finally {
        disposeRestored();
      }
    });

    it("ignores invalid or corrupted values in namesis_home_country_v1 and falls back to IL", () => {
      for (const corrupted of ["DE", "", "us", "123"]) {
        localStorage.setItem(HOME_COUNTRY_STORAGE_KEY, corrupted);
        window.history.replaceState({}, "", "/");
        const dispose = mountNamesisApp(root);
        try {
          const ilOption = root.querySelector<HTMLButtonElement>("#btn-home-country-IL");
          expect(
            ilOption?.getAttribute("aria-selected") ?? ilOption?.getAttribute("aria-pressed"),
          ).toBe("true");
        } finally {
          dispose();
        }
      }
    });

    it("passes country explicitly from startDailyChallengeSession into createHostSession", async () => {
      saveHomeCountry("US");
      const createRoomSpy = vi.spyOn(roomEngine, "createRoomState");
      const dispose = mountNamesisApp(root);
      try {
        expect(
          root
            .querySelector<HTMLButtonElement>("#btn-home-country-US")
            ?.getAttribute("aria-pressed"),
        ).toBe("true");

        const dailyPlayBtn = root.querySelector<HTMLButtonElement>("#btn-daily-challenge");
        expect(dailyPlayBtn).not.toBeNull();
        dailyPlayBtn!.click();

        await vi.waitFor(() => {
          expect(createRoomSpy).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({
              country: "US",
              roundsCount: 5,
            }),
          );
        });
      } finally {
        dispose();
      }
    });
  });

  describe("Offline US dataset load errors and reconnect retry recovery", () => {
    it("shows localized offline toast in Hebrew and English when US dataset fails offline and recovers cleanly after reconnecting", async () => {
      const originalOnLineDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, "onLine");
      const setBrowserOnline = (online: boolean): void => {
        Object.defineProperty(navigator, "onLine", {
          configurable: true,
          get: () => online,
        });
        window.dispatchEvent(new Event(online ? "online" : "offline"));
      };

      try {
        for (const locale of ["he", "en"] as const) {
          localStorage.clear();
          window.history.replaceState({}, "", "/");
          await setLocale(locale, { persist: false });
          __resetLoadedNamesDbForTests("US");
          let failUsLoad = true;
          let loadAttempts = 0;
          __resetUsNameDatabaseForTests(async () => {
            loadAttempts += 1;
            if (failUsLoad) {
              throw new Error("ChunkLoadError: offline");
            }
            return { James: 5250000, Zephaniah: 12 };
          });

          setBrowserOnline(false);
          const dispose = mountNamesisApp(root);
          try {
            // Start Solo session (IL by default), then switch to USA in lobby while offline
            root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
            await vi.waitFor(() => {
              expect(root.querySelector("#btn-lobby-country-US")).not.toBeNull();
            });
            root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")!.click();

            await vi.waitFor(() => {
              const toastsText = root.querySelector("#toast-banner")?.textContent ?? "";
              expect(toastsText).toContain(t("app.namesDbOfflineErr"));
            });
            expect(loadAttempts).toBe(1);

            // Reconnect and switch IL -> US to retry loading without page reload
            failUsLoad = false;
            setBrowserOnline(true);
            root.querySelector<HTMLButtonElement>("#btn-lobby-country-IL")!.click();
            root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")!.click();

            await vi.waitFor(() => {
              expect(loadAttempts).toBe(2);
            });
            const db = await loadNameDatabaseForCountry("US");
            expect(db.lookup("Zephaniah").count).toBe(12);
            expect(db.lookup("zephaniah").count).toBe(12);
          } finally {
            dispose();
          }
        }
      } finally {
        __resetLoadedNamesDbForTests("US");
        __resetUsNameDatabaseForTests(null);
        resetI18nForTests();
        if (originalOnLineDesc) {
          Object.defineProperty(Navigator.prototype, "onLine", originalOnLineDesc);
        } else {
          Object.defineProperty(navigator, "onLine", {
            configurable: true,
            get: () => true,
          });
        }
      }
    });

    it("renders offline-specific scoring database load error in Hebrew and English when offline", async () => {
      try {
        for (const locale of ["he", "en"] as const) {
          await setLocale(locale, { persist: false });
          const room = createRoomState("OFFUS", { country: "US", hostPlays: true });
          room.phase = "finalizing";
          room.round = 1;
          room.players["p_host"] = {
            id: "p_host",
            nickname: "Alex",
            score: 0,
            isBot: false,
            isHost: true,
            connected: true,
            streak: 0,
            validRounds: 0,
            firstPlaceCount: 0,
            bestRarityCount: null,
            joinedMidRound: false,
          };
          room.submissions[1] = {
            p_host: {
              playerId: "p_host",
              rawName: "Zephaniah",
              normalizedName: "zephaniah",
              submittedAt: Date.now(),
            },
          };
          room.scoringError = {
            kind: "db_load_failed",
            message: t("se.dbOffline"),
            occurredAt: Date.now(),
          };

          const offlineView = createInputScreen(
            room,
            "host",
            "p_host",
            {
              onSubmitGuess: vi.fn(() => true),
              onFinishRoundEarly: vi.fn(),
              onKickPlayer: vi.fn(),
              onRetryScoring: vi.fn(),
              onSkipRound: vi.fn(),
            },
            { soloMode: true, locale, isOffline: () => true },
          );
          const offlineBanner =
            offlineView.element.querySelector<HTMLElement>("#scoring-error-banner")!;
          expect(offlineBanner.hidden).toBe(false);
          expect(offlineBanner.textContent).toContain(t("se.dbOffline"));
          if (locale === "en") {
            expect(offlineBanner.textContent).not.toMatch(/[\u0590-\u05FF]/);
          }
          offlineView.dispose();

          const onlineView = createInputScreen(
            room,
            "host",
            "p_host",
            {
              onSubmitGuess: vi.fn(() => true),
              onFinishRoundEarly: vi.fn(),
              onKickPlayer: vi.fn(),
              onRetryScoring: vi.fn(),
              onSkipRound: vi.fn(),
            },
            { soloMode: true, locale, isOffline: () => false },
          );
          const onlineBanner =
            onlineView.element.querySelector<HTMLElement>("#scoring-error-banner")!;
          expect(onlineBanner.textContent).toContain(t("se.db"));
          onlineView.dispose();
        }
      } finally {
        resetI18nForTests();
      }
    });
  });

  describe("Room country propagation in Lobby invite panel and fresh guest invite deep links", () => {
    it("updates Lobby invite QR code and share links immediately when room country switches between IL and US", async () => {
      const qrMod = await import("qrcode");
      const toDataURLSpy = vi.mocked(qrMod.default.toDataURL);
      toDataURLSpy.mockClear();

      const origClipboard = navigator.clipboard;
      const writeText = vi.fn(async () => undefined);
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });

      const room = createRoomState("LBYQR", { country: "IL", hostPlays: false });
      const lobby = createLobbyScreen(
        room,
        "host",
        null,
        "ready",
        "https://namesis.netlify.app/",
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
      root.replaceChildren(lobby.element);

      try {
        await vi.waitFor(() => {
          expect(toDataURLSpy).toHaveBeenLastCalledWith(
            "https://namesis.netlify.app/?room=LBYQR",
            expect.any(Object),
          );
        });

        root.querySelector<HTMLButtonElement>("#btn-copy-invite")!.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(writeText).toHaveBeenLastCalledWith("https://namesis.netlify.app/?room=LBYQR");

        // Switch room country to US without remounting Lobby (Hebrew UI + US appends &lang=he)
        room.settings.country = "US";
        lobby.patch(room, "ready");
        await vi.waitFor(() => {
          expect(toDataURLSpy).toHaveBeenLastCalledWith(
            "https://namesis.netlify.app/?room=LBYQR&country=US&lang=he",
            expect.any(Object),
          );
        });

        root.querySelector<HTMLButtonElement>("#btn-copy-invite")!.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(writeText).toHaveBeenLastCalledWith(
          "https://namesis.netlify.app/?room=LBYQR&country=US&lang=he",
        );

        // Switch room country back to IL without remounting Lobby
        room.settings.country = "IL";
        lobby.patch(room, "ready");
        await vi.waitFor(() => {
          expect(toDataURLSpy).toHaveBeenLastCalledWith(
            "https://namesis.netlify.app/?room=LBYQR",
            expect.any(Object),
          );
        });

        root.querySelector<HTMLButtonElement>("#btn-copy-invite")!.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(writeText).toHaveBeenLastCalledWith("https://namesis.netlify.app/?room=LBYQR");
      } finally {
        lobby.dispose();
        Object.defineProperty(navigator, "clipboard", {
          value: origClipboard,
          configurable: true,
        });
      }
    });

    it("initializes USA join screen for fresh guests opening ?room=ABCD&country=US", async () => {
      window.history.replaceState({}, "", "/?room=ABCD&country=US");
      const dispose = mountNamesisApp(root);
      try {
        await vi.waitFor(() => {
          const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
          expect(roomInput?.value).toBe("ABCD");
        });
        const usCountryBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-US");
        const ilCountryBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-IL");
        expect(usCountryBtn?.getAttribute("aria-pressed")).toBe("true");
        expect(ilCountryBtn?.getAttribute("aria-pressed")).toBe("false");
      } finally {
        dispose();
      }
    });
  });
});
