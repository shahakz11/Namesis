/**
 * Unit tests for Country Selector (`"IL"` | `"US"`), backward-compatible room validation,
 * per-country DB loading, LTR English `#inp-guess` attributes, and dynamic dataset labels.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetLoadedNamesDbForTests,
  getLoadedNamesDb,
  loadNamesTable,
  registerLoadedNamesDb,
} from "@/data/namesMeta";
import {
  __resetDefaultNameDatabaseForTests,
  __resetUsNameDatabaseForTests,
} from "@/engine/database";
import { createRoomState } from "@/engine/room";
import { getRarityTier } from "@/engine/scoring";
import { resetI18nForTests, setLocale } from "@/i18n";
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
import { openHowToPlayModal } from "./modals";
import { createCountdownScreen } from "./screens/countdown";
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

describe("Country bidi helpers, WCAG 3.1.2 lang scoping, and canonicalized arrows", () => {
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
});
