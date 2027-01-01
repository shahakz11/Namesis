/**
 * Cross-locale bidi (`dir`) and WCAG 2.2 SC 3.1.2 (`lang`) contract tests
 * and static regression guardrails for UI-locale vs. country-name helpers.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NameInsights } from "@/data/nameInsights";
import { createRoomState } from "@/engine/room";
import { getRarityTier } from "@/engine/scoring";
import { resetI18nForTests, setLocale } from "@/i18n";
import type { GameCountry, RoundResult, UiLocale } from "@/types";
import {
  applyCountryNameAttributes,
  applyUiLocaleAttributes,
  createCountryNameSpan,
  isolateCountryNameText,
  isolateUiLocaleText,
  renderCanonicalizedName,
} from "./bidi";
import {
  buildNameInsightsBody,
  createNameInsightsCard,
} from "./components/nameInsights/nameInsightsCard";
import { createSoloCareerStrip } from "./components/soloCareerStrip";
import { createTeamBadge } from "./components/teamBadge";
import { decorativeIcon, decorativeSeparator } from "./dom";
import { createCountdownScreen } from "./screens/countdown";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";
import { createResultsScreen } from "./screens/results";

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

interface CrossLocaleCase {
  label: string;
  uiLocale: UiLocale;
  expectedUiDir: "rtl" | "ltr";
  country: GameCountry;
  expectedNameDir: "rtl" | "ltr";
  expectedNameLang: "he" | "en";
  constraintId: "starts_a" | "starts_alef";
  customPool: ("starts_a" | "ends_vowel" | "starts_alef" | "length_5")[];
  validInput: string;
  invalidInput: string;
  submittedName: string;
  canonicalName: string;
  secondName: string;
  expectedCanonicalText: string;
}

const CROSS_LOCALE_MATRIX: readonly CrossLocaleCase[] = [
  {
    label: "Hebrew UI + US room (he + US)",
    uiLocale: "he",
    expectedUiDir: "rtl",
    country: "US",
    expectedNameDir: "ltr",
    expectedNameLang: "en",
    constraintId: "starts_a",
    customPool: ["starts_a", "ends_vowel"],
    validInput: "Amelia",
    invalidInput: "דוד",
    submittedName: "zephaniah",
    canonicalName: "Zephaniah",
    secondName: "Calliope",
    expectedCanonicalText: "zephaniah → Zephaniah",
  },
  {
    label: "English UI + IL room (en + IL)",
    uiLocale: "en",
    expectedUiDir: "ltr",
    country: "IL",
    expectedNameDir: "rtl",
    expectedNameLang: "he",
    constraintId: "starts_alef",
    customPool: ["starts_alef", "length_5"],
    validInput: "אביגיל",
    invalidInput: "Alice",
    submittedName: "בת שבע",
    canonicalName: "בת-שבע",
    secondName: "נועם",
    expectedCanonicalText: "בת שבע ← בת-שבע",
  },
];

describe("bidi helpers split (UI-locale vs. country-name)", () => {
  let root: HTMLElement;

  beforeEach(() => {
    resetI18nForTests();
    root = document.createElement("div");
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    resetI18nForTests();
    document.body.replaceChildren();
  });

  it("derives UI-locale attributes from UiLocale and name attributes from GameCountry", async () => {
    const node = document.createElement("div");

    applyUiLocaleAttributes(node, "he");
    expect(node.getAttribute("dir")).toBe("rtl");
    expect(node.getAttribute("lang")).toBe("he");

    applyUiLocaleAttributes(node, "en");
    expect(node.getAttribute("dir")).toBe("ltr");
    expect(node.getAttribute("lang")).toBe("en");

    // Defaults to active UI locale when locale is omitted
    await setLocale("en");
    const enBdi = isolateUiLocaleText("Starts with Alef");
    expect(enBdi.tagName).toBe("BDI");
    expect(enBdi.getAttribute("dir")).toBe("ltr");
    expect(enBdi.getAttribute("lang")).toBe("en");

    applyCountryNameAttributes(node, "IL");
    expect(node.getAttribute("dir")).toBe("rtl");
    expect(node.getAttribute("lang")).toBe("he");

    const usSpan = createCountryNameSpan("Calliope", "US");
    expect(usSpan.tagName).toBe("SPAN");
    expect(usSpan.getAttribute("dir")).toBe("ltr");
    expect(usSpan.getAttribute("lang")).toBe("en");

    const ilBdi = isolateCountryNameText("בת-שבע", "IL");
    expect(ilBdi.tagName).toBe("BDI");
    expect(ilBdi.getAttribute("dir")).toBe("rtl");
    expect(ilBdi.getAttribute("lang")).toBe("he");

    const canon = renderCanonicalizedName("zephaniah", "Zephaniah", "valid", "US");
    expect(canon).toBeInstanceOf(HTMLElement);
    expect((canon as HTMLElement).tagName).toBe("BDI");
    expect((canon as HTMLElement).getAttribute("dir")).toBe("ltr");
    expect((canon as HTMLElement).getAttribute("lang")).toBe("en");
    expect((canon as HTMLElement).textContent).toBe("zephaniah → Zephaniah");

    const plainIl = renderCanonicalizedName("נועם", "נועם", "valid", "IL");
    expect(plainIl).toBeInstanceOf(HTMLElement);
    expect((plainIl as HTMLElement).tagName).toBe("BDI");
    expect((plainIl as HTMLElement).getAttribute("dir")).toBe("rtl");
    expect((plainIl as HTMLElement).getAttribute("lang")).toBe("he");
    expect((plainIl as HTMLElement).textContent).toBe("נועם");

    expect(renderCanonicalizedName("", undefined, "no_submission", "US")).toBe("—");
    expect(renderCanonicalizedName("", "", "valid", "IL")).toBe("—");
  });

  describe.each(CROSS_LOCALE_MATRIX)("cross-locale matrix: $label", (tc) => {
    beforeEach(async () => {
      await setLocale(tc.uiLocale);
    });

    it("keeps Lobby custom rule cards and guest summary in UI locale", () => {
      const room = createRoomState("XLOCLB", {
        country: tc.country,
        constraintMode: "custom",
        customConstraintPool: tc.customPool,
      });

      const hostLobby = createLobbyScreen(
        room,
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
        { locale: tc.uiLocale },
      );
      root.replaceChildren(hostLobby.element);

      const ruleCards = root.querySelectorAll<HTMLLabelElement>(
        '#custom-rule-list-container label[for^="custom-rule-"]',
      );
      expect(ruleCards.length).toBeGreaterThan(0);
      for (const card of ruleCards) {
        expect(card.getAttribute("dir")).toBe(tc.expectedUiDir);
        expect(card.getAttribute("lang")).toBe(tc.uiLocale);
      }
      hostLobby.dispose();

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
        { locale: tc.uiLocale },
      );
      root.replaceChildren(guestLobby.element);

      const summary = root.querySelector<HTMLElement>("#guest-custom-rules-summary");
      expect(summary?.getAttribute("lang")).toBeNull();
      const summaryBdi = summary?.querySelector<HTMLElement>("bdi");
      expect(summaryBdi?.getAttribute("dir")).toBe(tc.expectedUiDir);
      expect(summaryBdi?.getAttribute("lang")).toBe(tc.uiLocale);
      guestLobby.dispose();
    });

    it("keeps Countdown constraint heading and description in UI locale", () => {
      const room = createRoomState("XLOCCD", { country: tc.country, hostPlays: true });
      room.phase = "countdown";
      room.round = 1;
      room.constraint = tc.constraintId;

      const countdown = createCountdownScreen(room, 3, { locale: tc.uiLocale });
      root.replaceChildren(countdown.element);

      const h1 = root.querySelector<HTMLElement>("section h1");
      const p = root.querySelector<HTMLElement>("section p");
      expect(h1?.getAttribute("dir")).toBe(tc.expectedUiDir);
      expect(h1?.getAttribute("lang")).toBe(tc.uiLocale);
      expect(p?.getAttribute("dir")).toBe(tc.expectedUiDir);
      expect(p?.getAttribute("lang")).toBe(tc.uiLocale);
    });

    it("keeps Input banner, label, live feedback, and submit errors in UI locale while #inp-guess stays country-scoped", () => {
      const room = createRoomState("XLOCIN", { country: tc.country, hostPlays: true });
      room.phase = "input";
      room.round = 1;
      room.roundRemainingMs = 30_000;
      room.constraint = tc.constraintId;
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

      const view = createInputScreen(
        room,
        "host",
        "p_host",
        {
          onSubmitGuess: vi.fn(() => true),
          onFinishRoundEarly: vi.fn(),
          onKickPlayer: vi.fn(),
        },
        { locale: tc.uiLocale },
      );
      root.replaceChildren(view.element);

      const bannerH1 = root.querySelector<HTMLElement>("section h1");
      const bannerP = root.querySelector<HTMLElement>("section .input-rule-desc");
      const guessLabel = root.querySelector<HTMLLabelElement>('label[for="inp-guess"]');
      const guessInput = root.querySelector<HTMLInputElement>("#inp-guess");
      const liveFeedback = root.querySelector<HTMLElement>("#live-constraint-feedback");
      const submitError = root.querySelector<HTMLElement>("#submit-error-msg");

      expect(bannerH1?.getAttribute("dir")).toBe(tc.expectedUiDir);
      expect(bannerH1?.getAttribute("lang")).toBe(tc.uiLocale);
      expect(bannerP?.getAttribute("dir")).toBe(tc.expectedUiDir);
      expect(bannerP?.getAttribute("lang")).toBe(tc.uiLocale);
      expect(guessLabel?.getAttribute("dir")).toBe(tc.expectedUiDir);
      expect(guessLabel?.getAttribute("lang")).toBe(tc.uiLocale);
      expect(liveFeedback?.getAttribute("dir")).toBe(tc.expectedUiDir);
      expect(liveFeedback?.getAttribute("lang")).toBe(tc.uiLocale);

      // Empty #inp-guess uses UI-locale dir/lang for its localized placeholder
      expect(guessInput?.getAttribute("dir")).toBe(tc.expectedUiDir);
      expect(guessInput?.getAttribute("lang")).toBe(tc.uiLocale);

      // Typing invalid script switches #inp-guess to country-derived dir/lang while feedback stays in UI locale
      guessInput!.value = tc.invalidInput;
      guessInput!.dispatchEvent(new Event("input", { bubbles: true }));
      expect(guessInput?.getAttribute("dir")).toBe(tc.expectedNameDir);
      expect(guessInput?.getAttribute("lang")).toBe(tc.expectedNameLang);
      expect(liveFeedback?.hidden).toBe(false);
      expect(liveFeedback?.getAttribute("dir")).toBe(tc.expectedUiDir);
      expect(liveFeedback?.getAttribute("lang")).toBe(tc.uiLocale);

      root
        .querySelector<HTMLFormElement>("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      expect(submitError?.hidden).toBe(false);
      expect(submitError?.getAttribute("dir")).toBe(tc.expectedUiDir);
      expect(submitError?.getAttribute("lang")).toBe(tc.uiLocale);

      // Valid input keeps live feedback in UI locale
      guessInput!.value = tc.validInput;
      guessInput!.dispatchEvent(new Event("input", { bubbles: true }));
      expect(liveFeedback?.getAttribute("dir")).toBe(tc.expectedUiDir);
      expect(liveFeedback?.getAttribute("lang")).toBe(tc.uiLocale);

      view.dispose();
    });

    it("keeps Results header constraint and Podium recap badge in UI locale while player names keep country attributes", () => {
      const room = createRoomState("XLOCRP", {
        country: tc.country,
        hostPlays: true,
        roundsCount: 3,
      });
      room.phase = "results";
      room.round = 1;
      room.constraint = tc.constraintId;
      room.roundConstraints = { 1: tc.constraintId };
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
        nickname: "Maya",
        score: 80,
        isBot: true,
        isHost: false,
        connected: true,
        streak: 0,
        validRounds: 1,
        firstPlaceCount: 0,
        bestRarityCount: 450,
        joinedMidRound: false,
      };
      const roundResults: RoundResult[] = [
        {
          playerId: "p1",
          nickname: "Alex",
          submittedName: tc.submittedName,
          canonicalName: tc.canonicalName,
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
          nickname: "Maya",
          submittedName: tc.secondName,
          canonicalName: tc.secondName,
          count: 450,
          source: "local_db",
          status: "valid",
          rank: 2,
          basePoints: 70,
          rarityBonus: 10,
          points: 80,
          rarityPct: 72,
          rarityTier: getRarityTier(450),
        },
      ];
      room.roundResults[1] = roundResults;
      room.rarestOverall = {
        playerId: "p1",
        name: tc.canonicalName,
        count: 12,
        nickname: "Alex",
        round: 1,
      };
      room.mostCommonOverall = {
        playerId: "p2",
        name: tc.secondName,
        count: 12500,
        nickname: "Maya",
        round: 1,
      };

      // Results screen
      const resultsView = createResultsScreen(
        room,
        "host",
        "p1",
        new Map(),
        { onNextRound: vi.fn(), onPlayCue: vi.fn() },
        { locale: tc.uiLocale },
      );
      root.replaceChildren(resultsView.element);

      const headerBdi = root.querySelector<HTMLElement>(`bdi[lang="${tc.uiLocale}"]`);
      expect(headerBdi).not.toBeNull();
      expect(headerBdi?.getAttribute("dir")).toBe(tc.expectedUiDir);

      const resultsNameBdi = Array.from(
        root.querySelectorAll<HTMLElement>(`bdi[lang="${tc.expectedNameLang}"]`),
      ).find((node) => node.textContent === tc.expectedCanonicalText);
      expect(resultsNameBdi).toBeDefined();
      expect(resultsNameBdi?.getAttribute("dir")).toBe(tc.expectedNameDir);
      expect(resultsNameBdi?.parentElement?.tagName).toBe("DIV");
      expect(resultsNameBdi?.parentElement?.getAttribute("dir")).toBeNull();
      expect(resultsNameBdi?.parentElement?.getAttribute("lang")).toBeNull();

      const resultsPlainNameBdi = Array.from(
        root.querySelectorAll<HTMLElement>(`bdi[lang="${tc.expectedNameLang}"]`),
      ).find((node) => node.textContent === tc.secondName && node.parentElement?.tagName === "DIV");
      expect(resultsPlainNameBdi).toBeDefined();
      expect(resultsPlainNameBdi?.getAttribute("dir")).toBe(tc.expectedNameDir);
      expect(resultsPlainNameBdi?.parentElement?.getAttribute("dir")).toBeNull();
      expect(resultsPlainNameBdi?.parentElement?.getAttribute("lang")).toBeNull();
      resultsView.dispose();

      // Podium screen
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
        { locale: tc.uiLocale },
      );
      root.replaceChildren(podiumView.element);

      const recapTrigger = root.querySelector<HTMLElement>("#recap-round-trigger-1");
      const constraintBadge = recapTrigger?.querySelector<HTMLElement>(
        `span[lang="${tc.uiLocale}"]`,
      );
      expect(constraintBadge).not.toBeNull();
      expect(constraintBadge?.getAttribute("dir")).toBe(tc.expectedUiDir);

      // Round history rarest-name chip isolates dataset name inside <bdi dir lang>
      const recapRarestBdi = Array.from(
        recapTrigger?.querySelectorAll<HTMLElement>(`bdi[lang="${tc.expectedNameLang}"]`) ?? [],
      ).find((node) => node.textContent === tc.canonicalName);
      expect(recapRarestBdi).toBeDefined();
      expect(recapRarestBdi?.getAttribute("dir")).toBe(tc.expectedNameDir);

      // Podium highlight cards isolate dataset names inside neutral title divs
      for (const highlightName of [tc.canonicalName, tc.secondName]) {
        const highlightBdi = Array.from(
          root.querySelectorAll<HTMLElement>(`bdi[lang="${tc.expectedNameLang}"]`),
        ).find(
          (node) => node.textContent === highlightName && node.parentElement?.tagName === "DIV",
        );
        expect(highlightBdi).toBeDefined();
        expect(highlightBdi?.getAttribute("dir")).toBe(tc.expectedNameDir);
        expect(highlightBdi?.parentElement?.getAttribute("dir")).toBeNull();
        expect(highlightBdi?.parentElement?.getAttribute("lang")).toBeNull();
      }

      const podiumNameBdi = Array.from(
        root.querySelectorAll<HTMLElement>(`bdi[lang="${tc.expectedNameLang}"]`),
      ).find((node) => node.textContent === tc.expectedCanonicalText);
      expect(podiumNameBdi).toBeDefined();
      expect(podiumNameBdi?.getAttribute("dir")).toBe(tc.expectedNameDir);
      expect(podiumNameBdi?.parentElement?.getAttribute("dir")).toBe(tc.expectedNameDir);
      expect(podiumNameBdi?.parentElement?.getAttribute("lang")).toBe(tc.expectedNameLang);
      podiumView.dispose?.();
    });

    it("inherits UI locale on NameInsightsCard switcher group while keeping country attributes on raw name chips and heading", () => {
      const card = createNameInsightsCard({
        country: tc.country,
        candidates: [
          { name: tc.canonicalName, playerNames: ["Alex"], isWinner: true },
          { name: tc.secondName, playerNames: ["Sam"] },
        ],
        loader: async () => null,
      });
      root.replaceChildren(card.element);

      const h2 = card.element.querySelector<HTMLElement>("h2");
      expect(h2?.getAttribute("lang")).toBeNull();
      const h2Bdi = h2?.querySelector<HTMLElement>("bdi");
      expect(h2Bdi?.getAttribute("dir")).toBe(tc.expectedNameDir);
      expect(h2Bdi?.getAttribute("lang")).toBe(tc.expectedNameLang);
      expect(h2Bdi?.textContent).toBe(tc.canonicalName);

      const switcherGroup = card.element.querySelector<HTMLElement>('[role="group"]');
      expect(switcherGroup).not.toBeNull();
      expect(switcherGroup?.getAttribute("lang")).toBeNull();
      expect(switcherGroup?.getAttribute("dir")).toBeNull();

      const switcherButtons = switcherGroup?.querySelectorAll<HTMLButtonElement>("button") ?? [];
      expect(switcherButtons.length).toBe(2);
      for (const btn of switcherButtons) {
        expect(btn.getAttribute("dir")).toBe(tc.expectedNameDir);
        expect(btn.getAttribute("lang")).toBe(tc.expectedNameLang);
        const btnBdi = btn.querySelector<HTMLElement>("bdi");
        expect(btnBdi?.getAttribute("dir")).toBe(tc.expectedNameDir);
        expect(btnBdi?.getAttribute("lang")).toBe(tc.expectedNameLang);
      }

      card.dispose();
    });

    it("keeps NameInsightsCard switcher buttons neutral when chipPrefix is used while isolating dataset names in <bdi>", () => {
      const card = createNameInsightsCard({
        country: tc.country,
        candidates: [
          {
            name: tc.canonicalName,
            playerNames: ["Alex"],
            isWinner: true,
            chipPrefix: [decorativeIcon("🥇"), " "],
          },
          {
            name: tc.secondName,
            playerNames: ["Sam"],
            chipPrefix: ["You", " ", decorativeSeparator(""), " "],
          },
        ],
        loader: async () => null,
      });
      root.replaceChildren(card.element);

      const switcherButtons =
        card.element.querySelectorAll<HTMLButtonElement>('[role="group"] button') ?? [];
      expect(switcherButtons.length).toBe(2);
      const expectedNames = [tc.canonicalName, tc.secondName];
      switcherButtons.forEach((btn, idx) => {
        expect(btn.getAttribute("dir")).toBeNull();
        expect(btn.getAttribute("lang")).toBeNull();
        const nameBdi = btn.querySelector<HTMLElement>("bdi");
        expect(nameBdi).not.toBeNull();
        expect(nameBdi?.getAttribute("dir")).toBe(tc.expectedNameDir);
        expect(nameBdi?.getAttribute("lang")).toBe(tc.expectedNameLang);
        expect(nameBdi?.textContent).toBe(expectedNames[idx]);
      });

      card.dispose();
    });

    it("isolates rarest name inside <bdi dir lang> separate from parenthesized count in SoloCareerStrip", () => {
      const strip = createSoloCareerStrip(
        {
          version: 1,
          gamesPlayed: 5,
          wins: 3,
          bestScore: 340,
          currentStreak: 2,
          bestStreak: 3,
          rarestName: { name: tc.canonicalName, count: 12 },
          updatedAt: Date.now(),
        },
        { id: "test-solo-career-strip", country: tc.country },
      );
      root.replaceChildren(strip);

      const rarestStat = strip.querySelector<HTMLElement>('[data-stat="rarest-name"]');
      expect(rarestStat).not.toBeNull();
      const rarestBdi = rarestStat?.querySelector<HTMLElement>("bdi");
      expect(rarestBdi).not.toBeNull();
      expect(rarestBdi?.getAttribute("dir")).toBe(tc.expectedNameDir);
      expect(rarestBdi?.getAttribute("lang")).toBe(tc.expectedNameLang);
      expect(rarestBdi?.textContent).toBe(tc.canonicalName);

      const parentSpan = rarestBdi?.parentElement;
      expect(parentSpan?.tagName).toBe("SPAN");
      expect(parentSpan?.getAttribute("dir")).toBeNull();
      expect(parentSpan?.getAttribute("lang")).toBeNull();
      expect(parentSpan?.textContent).toBe(`${tc.canonicalName} (12)`);
    });
  });

  describe("Team Badge and Team Podium <bdi> isolation", () => {
    it("renders team.name inside <bdi> in createTeamBadge both with and without prefix while preserving truncation and tokens", () => {
      const team = { id: "team_1", name: "Alpha!", color: "crimson" as const };

      const plainBadge = createTeamBadge(team);
      const plainLabelSpan = plainBadge.querySelector<HTMLSpanElement>("span.truncate");
      expect(plainLabelSpan).not.toBeNull();
      expect(plainLabelSpan?.classList.contains("max-w-[11rem]")).toBe(true);
      const plainBdi = plainLabelSpan?.querySelector<HTMLElement>("bdi");
      expect(plainBdi).not.toBeNull();
      expect(plainBdi?.textContent).toBe("Alpha!");
      expect(plainLabelSpan?.textContent).toBe("Alpha!");
      expect(plainBadge.className).toContain("text-rose-100");

      const prefixedBadge = createTeamBadge(team, { prefix: "הקבוצה שלך" });
      const prefixedLabelSpan = prefixedBadge.querySelector<HTMLSpanElement>("span.truncate");
      expect(prefixedLabelSpan).not.toBeNull();
      expect(prefixedLabelSpan?.classList.contains("max-w-[11rem]")).toBe(true);
      const prefixedBdi = prefixedLabelSpan?.querySelector<HTMLElement>("bdi");
      expect(prefixedBdi).not.toBeNull();
      expect(prefixedBdi?.textContent).toBe("Alpha!");
      // Prefix remains outside <bdi> in host UI direction
      expect(prefixedLabelSpan?.firstChild?.nodeType).toBe(Node.TEXT_NODE);
      expect(prefixedLabelSpan?.firstChild?.textContent).toBe("הקבוצה שלך: ");
      expect(prefixedLabelSpan?.textContent).toBe("הקבוצה שלך: Alpha!");
    });

    it("wraps Team Podium squad names and ·-joined member nicknames in <bdi> across cards and standings rows", async () => {
      for (const locale of ["he", "en"] as const) {
        await setLocale(locale, { persist: false });
        const room = createRoomState("TPBD1", {
          teamMode: true,
          teamCount: 2,
          hostPlays: true,
          roundsCount: 3,
        });
        room.phase = "podium";
        room.round = 3;
        room.teams = {
          team_1: { id: "team_1", name: "Alpha Squad!", color: "crimson" },
          team_2: { id: "team_2", name: "קבוצת כחול!", color: "cobalt" },
        };
        room.players = {
          p1: {
            id: "p1",
            nickname: "נועה",
            teamId: "team_1",
            score: 200,
            isBot: false,
            isHost: true,
            connected: true,
            joinedMidRound: false,
            streak: 1,
            validRounds: 3,
            firstPlaceCount: 2,
            bestRarityCount: 12,
          },
          p2: {
            id: "p2",
            nickname: "Alex!",
            teamId: "team_1",
            score: 160,
            isBot: false,
            isHost: false,
            connected: true,
            joinedMidRound: false,
            streak: 0,
            validRounds: 3,
            firstPlaceCount: 0,
            bestRarityCount: 40,
          },
          p3: {
            id: "p3",
            nickname: "Maya!",
            teamId: "team_2",
            score: 120,
            isBot: false,
            isHost: false,
            connected: true,
            joinedMidRound: false,
            streak: 0,
            validRounds: 2,
            firstPlaceCount: 0,
            bestRarityCount: 80,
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
          { locale },
        );
        root.replaceChildren(view.element);

        // Team Podium card: h2 wraps team name in <bdi>, p wraps each member nickname in <bdi> separated by " · "
        const team1Card = root.querySelector<HTMLElement>('[data-podium-team-id="team_1"]');
        expect(team1Card).not.toBeNull();
        const cardH2Bdi = team1Card?.querySelector<HTMLElement>("h2 > bdi");
        expect(cardH2Bdi).not.toBeNull();
        expect(cardH2Bdi?.textContent).toBe("Alpha Squad!");

        const cardRosterP = team1Card?.querySelector<HTMLParagraphElement>("p");
        expect(cardRosterP).not.toBeNull();
        const cardRosterBdis = Array.from(cardRosterP?.querySelectorAll("bdi") ?? []);
        expect(cardRosterBdis.map((el) => el.textContent)).toEqual(["נועה", "Alex!"]);
        expect(cardRosterP?.textContent).toBe("נועה · Alex!");

        // Team Podium standings row: badge wraps team name in <bdi> and roster span wraps each member nickname in <bdi>
        const team1Row = root.querySelector<HTMLElement>('[data-podium-standing-team-id="team_1"]');
        expect(team1Row).not.toBeNull();
        const rowBadgeBdi = team1Row?.querySelector<HTMLElement>("span.truncate > bdi");
        expect(rowBadgeBdi?.textContent).toBe("Alpha Squad!");

        const rowRosterSpan = team1Row?.querySelector<HTMLSpanElement>("span.text-slate-300");
        expect(rowRosterSpan).not.toBeNull();
        const rowRosterBdis = Array.from(rowRosterSpan?.querySelectorAll("bdi") ?? []);
        expect(rowRosterBdis.map((el) => el.textContent)).toEqual(["נועה", "Alex!"]);
        expect(rowRosterSpan?.textContent).toBe("נועה · Alex!");

        view.dispose?.();
      }
    });
  });

  describe("buildNameInsightsBody SSA BiDi isolation", () => {
    const usInsights: NameInsights = {
      name: "Maryrose",
      country: "US",
      total: 2314,
      gender: { male: 0, female: 2314 },
      decades: [
        {
          label: "1880s",
          shortLabel: "1880s",
          startYear: 1880,
          endYear: 1889,
          count: 12,
        },
        {
          label: "2020s",
          shortLabel: "2020s",
          startYear: 2020,
          endYear: 2025,
          count: 18,
        },
      ],
      peakYear: 1926,
      peakYearCount: 44,
      attribution: {
        sourceName: "Official U.S. SSA Data (1880–2025)",
        shortSource: "SSA (1880–2025)",
        yearRange: "1880–2025",
        metricKind: "births",
      },
    };

    const ilInsights: NameInsights = {
      name: "נועם",
      country: "IL",
      total: 42000,
      gender: { male: 24000, female: 18000 },
      sectors: { jewish: 41000, muslim: 500, christian: 300, druze: 200 },
      decades: [
        {
          label: "1949–1959",
          shortLabel: "50׳",
          startYear: 1949,
          endYear: 1959,
          count: 500,
        },
        {
          label: "2020–2024",
          shortLabel: "20׳",
          startYear: 2020,
          endYear: 2024,
          count: 8500,
        },
      ],
      peakYear: 2012,
      peakYearCount: 1950,
      attribution: {
        sourceName: "נתוני הלמ״ס הרשמיים",
        shortSource: "למ״ס (1949–2024)",
        yearRange: "1949–2024",
        metricKind: "residents",
      },
    };

    it('wraps SSA (1880–2025) in <bdi dir="ltr"> for both total badge and chart attribution in Hebrew US mode', async () => {
      await setLocale("he");
      const body = buildNameInsightsBody(usInsights);
      root.replaceChildren(body);

      expect(body.getAttribute("dir")).toBe("rtl");

      const totalBadge = body.querySelector<HTMLElement>("[data-insights-total-badge]");
      expect(totalBadge).not.toBeNull();
      expect(totalBadge?.textContent).toBe("2,314 לידות ב-SSA (1880–2025)");
      const badgeBdi = totalBadge?.querySelector<HTMLElement>("bdi");
      expect(badgeBdi).not.toBeNull();
      expect(badgeBdi?.getAttribute("dir")).toBe("ltr");
      expect(badgeBdi?.textContent).toBe("SSA (1880–2025)");

      const attribution = body.querySelector<HTMLElement>("[data-insights-attribution]");
      expect(attribution).not.toBeNull();
      expect(attribution?.textContent).toBe("מקור: SSA (1880–2025)");
      const attrBdi = attribution?.querySelector<HTMLElement>("bdi");
      expect(attrBdi).not.toBeNull();
      expect(attrBdi?.getAttribute("dir")).toBe("ltr");
      expect(attrBdi?.textContent).toBe("SSA (1880–2025)");
    });

    it("preserves Israeli CBS plain-text formatting without <bdi> in Hebrew IL mode", async () => {
      await setLocale("he");
      const body = buildNameInsightsBody(ilInsights);
      root.replaceChildren(body);

      const totalBadge = body.querySelector<HTMLElement>("[data-insights-total-badge]");
      expect(totalBadge?.textContent).toBe("42,000 אנשים בישראל");
      expect(totalBadge?.querySelector("bdi")).toBeNull();

      const attribution = body.querySelector<HTMLElement>("[data-insights-attribution]");
      expect(attribution?.textContent).toBe("מקור: למ״ס (1949–2024)");
      expect(attribution?.querySelector("bdi")).toBeNull();
    });

    it("falls back cleanly to plain text for English US total badge and preserves English textContent", async () => {
      await setLocale("en");
      const body = buildNameInsightsBody(usInsights);
      root.replaceChildren(body);

      expect(body.getAttribute("dir")).toBe("ltr");

      const totalBadge = body.querySelector<HTMLElement>("[data-insights-total-badge]");
      expect(totalBadge?.textContent).toBe("2,314 SSA births (1880–2025)");
      expect(totalBadge?.querySelector("bdi")).toBeNull();

      const attribution = body.querySelector<HTMLElement>("[data-insights-attribution]");
      expect(attribution?.textContent).toBe("Source: SSA (1880–2025)");
    });
  });

  describe("static regression guardrails", () => {
    const uiDir = resolve(process.cwd(), "src/ui");
    const targetFiles = [
      "bidi.ts",
      "dom.ts",
      "screens/input.ts",
      "screens/lobby.ts",
      "screens/countdown.ts",
      "screens/results.ts",
      "screens/podium.ts",
      "components/nameInsights/nameInsightsCard.ts",
      "components/soloCareerStrip.ts",
    ] as const;

    it("forbids legacy coupled country-text helper names across UI files", () => {
      const legacyNames = [
        "applyCountryTextAttributes",
        "createCountryTextSpan",
        "isolateCountryText",
      ];
      for (const relPath of targetFiles) {
        const source = readFileSync(resolve(uiDir, relPath), "utf8");
        for (const legacyName of legacyNames) {
          expect(source, `${relPath} must not reference legacy ${legacyName}`).not.toContain(
            legacyName,
          );
        }
      }
    });

    it("forbids name-only bidi helpers on localized constraint, feedback, error, and switcher-group elements", () => {
      // lobby.ts and countdown.ts render localized rules/chrome only and must not use name-only helpers
      for (const relPath of ["screens/lobby.ts", "screens/countdown.ts"] as const) {
        const source = readFileSync(resolve(uiDir, relPath), "utf8");
        expect(source).not.toMatch(
          /\b(applyCountryNameAttributes|createCountryNameSpan|isolateCountryNameText)\b/,
        );
      }

      // Name-only helpers must never wrap localized constraint, feedback, error, or guessLabel targets
      const forbiddenCallPatterns: readonly RegExp[] = [
        /\b(?:applyCountryNameAttributes|createCountryNameSpan|isolateCountryNameText)\(\s*(?:liveFeedbackMsg|liveFeedbackMsgEl|submitErrorMsg|guessLabel|constraintBadge)\b/,
        /\b(?:applyCountryNameAttributes|createCountryNameSpan|isolateCountryNameText)\([\s\S]{0,160}\b(?:constraint\.label|constraint\.description|constraintLabel|shownRuleLabels|openConstraintDescription|custom-rule-)\b/,
      ];

      for (const relPath of targetFiles.filter((f) => f !== "bidi.ts" && f !== "dom.ts")) {
        const source = readFileSync(resolve(uiDir, relPath), "utf8");
        for (const pattern of forbiddenCallPatterns) {
          expect(
            source,
            `${relPath} must not apply name-only bidi helpers to localized UI chrome`,
          ).not.toMatch(pattern);
        }
      }

      // nameInsightsCard.ts must not hardcode lang="en" on the role="group" switcher container
      const insightsSource = readFileSync(
        resolve(uiDir, "components/nameInsights/nameInsightsCard.ts"),
        "utf8",
      );
      expect(insightsSource).not.toMatch(/role:\s*"group"[\s\S]{0,120}lang:\s*"en"/);
    });

    it('forbids applying applyCountryNameAttributes directly to block el("div", ...) nodes', () => {
      const forbiddenDivPattern = /\bapplyCountryNameAttributes\(\s*el\(\s*["']div["']/;
      for (const relPath of targetFiles.filter((f) => f !== "bidi.ts" && f !== "dom.ts")) {
        const source = readFileSync(resolve(uiDir, relPath), "utf8");
        expect(
          source,
          `${relPath} must not call applyCountryNameAttributes on el("div", ...) — use inline isolateCountryNameText inside a neutral div instead`,
        ).not.toMatch(forbiddenDivPattern);
      }
    });
  });
});
