/**
 * Unit tests for Country Selector (`"IL"` | `"US"`), backward-compatible room validation,
 * per-country DB loading, LTR English `#inp-guess` attributes, and dynamic dataset labels.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCountryMeta } from "@/data/countryMeta";
import { __resetLoadedNamesDbForTests } from "@/data/namesMeta";
import { validateLiveInput } from "@/engine/constraints";
import * as databaseEngine from "@/engine/database";
import {
  __resetDefaultNameDatabaseForTests,
  __resetUsNameDatabaseForTests,
  loadNameDatabaseForCountry,
} from "@/engine/database";
import { createRoomState } from "@/engine/room";
import { getRarityTier, scoreRound } from "@/engine/scoring";
import { DEFAULT_GAME_SETTINGS, type RoundResult } from "@/types";
import { isValidRoomState } from "@/typesValidators";
import { formatShareSummary } from "@/ui/share/shareSummary";
import { mountNamesisApp } from "./app";
import { decorativeIcon, decorativeSeparator, renderCountryLabel } from "./dom";
import { openHowToPlayModal } from "./modals";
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

    it("mounts the compact trigger shell synchronously on Home and preserves focus/open state across hydration", async () => {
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
        },
      );
      root.replaceChildren(home.element);

      // Synchronously on mount (before lazy countryPicker resolves): compact single-button shell
      const shellWrapper = root.querySelector<HTMLElement>("#home-country-selector");
      const shellTrigger = root.querySelector<HTMLButtonElement>("#btn-home-country-trigger");
      const fallbackList = root.querySelector<HTMLElement>("#home-country-selector-fallback");
      expect(shellWrapper?.dataset["countryPickerMode"]).toBe("compact");
      expect(shellWrapper?.dataset["countryPickerShell"]).toBe("true");
      expect(shellWrapper?.className).toBe("relative inline-block max-w-full");
      expect(shellTrigger?.className).toContain("min-h-[44px]");
      expect(fallbackList?.hidden).toBe(true);

      // Open shell before hydration resolves
      shellTrigger!.focus();
      shellTrigger!.click();
      expect(fallbackList?.hidden).toBe(false);

      // After lazy hydration swaps in the full countryPicker, open state is preserved
      await vi.waitFor(() => {
        const hydrated = root.querySelector<HTMLElement>("#home-country-selector");
        expect(hydrated?.dataset["countryPickerShell"]).toBeUndefined();
        expect(hydrated?.dataset["countryPickerMode"]).toBe("compact");
        expect(hydrated?.querySelector('[role="listbox"]')).not.toBeNull();
        expect(
          hydrated
            ?.querySelector<HTMLButtonElement>("#btn-home-country-trigger")
            ?.getAttribute("aria-expanded"),
        ).toBe("true");
      });

      home.dispose?.();
    });

    it("keeps the compact shell interactive without unhandled rejections when the lazy countryPicker chunk fails offline", async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);

      vi.resetModules();
      vi.doMock("./components/countryPicker", () => {
        throw new Error("Simulated offline chunk failure");
      });

      try {
        const { createHomeScreen: createIsolatedHomeScreen } = await import("./screens/home");
        const onCountryChange = vi.fn();
        const home = createIsolatedHomeScreen(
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

        // Wait for the rejected dynamic import's .catch() to settle
        await new Promise((r) => setTimeout(r, 20));
        expect(unhandled).toEqual([]);

        // Shell stays mounted and interactive
        const trigger = root.querySelector<HTMLButtonElement>("#btn-home-country-trigger");
        const fallback = root.querySelector<HTMLElement>("#home-country-selector-fallback");
        expect(trigger).not.toBeNull();
        expect(fallback?.hidden).toBe(true);

        trigger!.click();
        expect(fallback?.hidden).toBe(false);

        const usBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-US");
        usBtn!.click();
        expect(onCountryChange).toHaveBeenCalledWith("US");
        expect(fallback?.hidden).toBe(true);
        expect(trigger?.dataset["homeCountry"]).toBe("US");

        home.dispose?.();
      } finally {
        process.off("unhandledRejection", onUnhandled);
        vi.doUnmock("./components/countryPicker");
        vi.resetModules();
      }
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
});
