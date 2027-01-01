/**
 * DOM regression guard verifying that decorative emojis, flags, bullets, and pipe dividers
 * across audited UI modules are wrapped in `aria-hidden="true"` containers (WCAG 2.2 SC 1.1.1).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { getRarityTier } from "@/engine/scoring";
import { resetI18nForTests, setLocale } from "@/i18n";
import { deferredEnCatalog } from "@/i18n/deferredEn";
import { deferredHeCatalog } from "@/i18n/deferredHe";
import { enCatalog } from "@/i18n/en";
import { heCatalog } from "@/i18n/he";
import { loadDailyChallengeState } from "@/network/storage/dailyHistory";
import type { RoundResult } from "@/types";
import { mountNamesisApp } from "./app";
import { createDailyChallengeComparisonCard } from "./components/dailyChallengeComparison";
import { createImportedPresetBanner } from "./components/importedPresetBanner";
import { createNameInsightsCard } from "./components/nameInsights/nameInsightsCard";
import { createSoloCareerStrip } from "./components/soloCareerStrip";
import { decorativeIcon, decorativeSeparator } from "./dom";
import { openDailyHubModal, openHowToPlayModal } from "./modals";
import { createHomeScreen } from "./screens/home";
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

/**
 * Matches known decorative glyphs that must be hidden from assistive technologies:
 * - Bullet separator (`•`)
 * - Pipe divider (`|`)
 * - Regional indicator flag pairs (e.g. `🇮🇱`, `🇺🇸`)
 * - Decorative emojis (`\p{Extended_Pictographic}`, e.g. `💎`, `🥇`, `🥈`, `🥉`, `😅`, `💥`, `🏆`, `🎯`, `🔒`, `🌶️`, `✨`, `🌟`, `👍`, `🔥`)
 * - Decorative checkmarks (`✓`, `✔`)
 */
const DECORATIVE_GLYPH_RE = /•|\||[\u{1F1E6}-\u{1F1FF}]{2}|\p{Extended_Pictographic}|✓|✔/u;

/**
 * Matches raw decorative emojis, flags, and checkmarks that must never appear in
 * localized i18n string catalogs (WCAG 2.2 SC 1.1.1).
 */
const CATALOG_DECORATIVE_GLYPH_RE = /[\u{1F1E6}-\u{1F1FF}]{2}|\p{Extended_Pictographic}|✓|✔/u;

interface UnhiddenDecorativeViolation {
  glyph: string;
  text: string;
  parentTag: string;
  parentId: string;
}

function isHiddenFromAt(node: Node | null): boolean {
  let current: Node | null = node;
  while (current) {
    if (current.nodeType === Node.ELEMENT_NODE) {
      const el = current as Element;
      if (el.getAttribute("aria-hidden") === "true" || el.hasAttribute("hidden")) {
        return true;
      }
    }
    current = current.parentNode;
  }
  return false;
}

function findUnhiddenDecorativeGlyphs(
  root: Element,
  pattern: RegExp = DECORATIVE_GLYPH_RE,
): UnhiddenDecorativeViolation[] {
  const violations: UnhiddenDecorativeViolation[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current) {
    const text = current.textContent ?? "";
    if (text && !isHiddenFromAt(current.parentNode)) {
      const match = pattern.exec(text);
      if (match) {
        const parent = current.parentElement;
        violations.push({
          glyph: match[0],
          text: text.trim(),
          parentTag: parent?.tagName ?? "UNKNOWN",
          parentId: parent?.id ?? "",
        });
      }
    }
    current = walker.nextNode();
  }
  return violations;
}

function getAccessibleText(el: Element): string {
  let out = "";
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      out += child.textContent ?? "";
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const childEl = child as Element;
      if (childEl.getAttribute("aria-hidden") === "true" || childEl.hasAttribute("hidden")) {
        continue;
      }
      out += getAccessibleText(childEl);
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

describe("Decorative glyph accessibility DOM guard (WCAG 2.2 SC 1.1.1)", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    resetI18nForTests();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
    vi.restoreAllMocks();
  });

  it("flags unhidden decorative emojis, flags, bullets, and pipe dividers and ignores aria-hidden ones", () => {
    const sample = document.createElement("div");
    sample.appendChild(document.createTextNode("💎 100"));
    expect(findUnhiddenDecorativeGlyphs(sample)).toHaveLength(1);

    sample.replaceChildren(decorativeIcon("💎"), " 100");
    expect(findUnhiddenDecorativeGlyphs(sample)).toEqual([]);

    sample.replaceChildren(document.createTextNode("🇮🇱 ישראל"));
    expect(findUnhiddenDecorativeGlyphs(sample)).toHaveLength(1);

    sample.replaceChildren(document.createTextNode("עב | EN"));
    expect(findUnhiddenDecorativeGlyphs(sample)).toHaveLength(1);

    sample.replaceChildren(document.createTextNode("You • Alice"));
    expect(findUnhiddenDecorativeGlyphs(sample)).toHaveLength(1);

    sample.replaceChildren("You ", decorativeSeparator(""), " Alice");
    expect(findUnhiddenDecorativeGlyphs(sample)).toEqual([]);

    sample.replaceChildren(document.createTextNode("✓ Ready"));
    expect(findUnhiddenDecorativeGlyphs(sample)).toHaveLength(1);

    sample.replaceChildren(document.createTextNode("Spicy 🌶️"));
    expect(findUnhiddenDecorativeGlyphs(sample)).toHaveLength(1);

    sample.replaceChildren("Spicy ", decorativeIcon("🌶️"));
    expect(findUnhiddenDecorativeGlyphs(sample)).toEqual([]);
  });

  it("enforces zero raw decorative emojis or checkmarks across all four i18n catalogs", () => {
    const catalogs: ReadonlyArray<readonly [string, Record<string, string>]> = [
      ["src/i18n/en.ts", enCatalog],
      ["src/i18n/he.ts", heCatalog],
      ["src/i18n/deferredEn.ts", deferredEnCatalog],
      ["src/i18n/deferredHe.ts", deferredHeCatalog],
    ];

    const violations: string[] = [];
    for (const [catalogName, entries] of catalogs) {
      for (const [key, value] of Object.entries(entries)) {
        const match = CATALOG_DECORATIVE_GLYPH_RE.exec(value);
        if (match) {
          violations.push(
            `${catalogName}["${key}"] contains "${match[0]}" in ${JSON.stringify(value)}`,
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("hides only the pipe divider inside #btn-lang-switcher while tagging segment languages and exposing sr-only action", async () => {
    const dispose = mountNamesisApp(root);
    try {
      const switcher = root.querySelector<HTMLButtonElement>("#btn-lang-switcher");
      expect(switcher).not.toBeNull();
      expect(switcher!.getAttribute("aria-label")).toBeNull();
      expect(findUnhiddenDecorativeGlyphs(switcher!)).toEqual([]);
      const [heSpan, pipeSpan, enSpan, srSpan] = Array.from(switcher!.querySelectorAll("span"));
      expect(heSpan?.getAttribute("lang")).toBe("he");
      expect(enSpan?.getAttribute("lang")).toBe("en");
      expect(pipeSpan?.getAttribute("aria-hidden")).toBe("true");
      expect(pipeSpan?.textContent).toBe("|");
      expect(heSpan?.getAttribute("aria-hidden")).toBeNull();
      expect(enSpan?.getAttribute("aria-hidden")).toBeNull();
      expect(srSpan?.className).toContain("sr-only");
      expect(getAccessibleText(switcher!)).toBe("עב EN החלפת שפה לאנגלית");
      expect(getAccessibleText(switcher!)).not.toContain("|");

      await setLocale("en", { persist: false });
      expect(heSpan?.getAttribute("lang")).toBe("he");
      expect(enSpan?.getAttribute("lang")).toBe("en");
      expect(heSpan?.getAttribute("aria-hidden")).toBeNull();
      expect(enSpan?.getAttribute("aria-hidden")).toBeNull();
      expect(getAccessibleText(switcher!)).toBe("עב EN Switch language to Hebrew");
    } finally {
      dispose();
    }
  });

  it("hides the bullet separator in the Home host resume banner across Hebrew and English", async () => {
    const renderBanner = () =>
      createHomeScreen(
        {
          initialRoomCode: "",
          initialNickname: "",
          isDeepLinked: false,
          isJoining: false,
          errorMessage: "",
          selectedCountry: "IL",
          resumeHostSession: {
            roomCode: "HOST1",
            phase: "lobby",
            round: 1,
            roundsCount: 5,
            playerCount: 3,
          },
        },
        {
          onSoloQuickPlay: vi.fn(),
          onCreateHostRoom: vi.fn(),
          onJoinRoom: vi.fn(),
          onClearDeepLink: vi.fn(),
          onResumeHostSession: vi.fn(),
        },
      );

    const heHome = renderBanner();
    root.replaceChildren(heHome.element);
    const heBanner = root.querySelector("#resume-host-session-banner");
    expect(heBanner).not.toBeNull();
    expect(findUnhiddenDecorativeGlyphs(heBanner!)).toEqual([]);
    expect(heBanner!.textContent).toContain("•");
    expect(getAccessibleText(heBanner!)).not.toContain("•");
    heHome.dispose?.();

    await setLocale("en");
    const enHome = renderBanner();
    root.replaceChildren(enHome.element);
    const enBanner = root.querySelector("#resume-host-session-banner");
    expect(enBanner).not.toBeNull();
    expect(findUnhiddenDecorativeGlyphs(enBanner!)).toEqual([]);
    expect(enBanner!.textContent).toContain("•");
    expect(getAccessibleText(enBanner!)).not.toContain("•");
    enHome.dispose?.();
  });

  it("hides country flags and bullets in Daily Hub modal (Stats & Archive tabs)", () => {
    const storage = loadDailyChallengeState(undefined, "IL");
    const modal = openDailyHubModal(root, {
      storage,
      todayDateKey: "2026-04-10",
      country: "IL",
      initialTab: "stats",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });

    try {
      expect(findUnhiddenDecorativeGlyphs(modal.element)).toEqual([]);
      const title = modal.element.querySelector("#daily-hub-modal-title");
      expect(title).not.toBeNull();
      expect(getAccessibleText(title!)).not.toContain("🇮🇱");

      // Switch to Archive tab and verify selected-day bar & footer hint have zero unhidden bullets
      modal.element.querySelector<HTMLButtonElement>("#daily-hub-tab-archive")?.click();
      expect(findUnhiddenDecorativeGlyphs(modal.element)).toEqual([]);
    } finally {
      modal.close();
    }
  });

  it("hides the bullet separator in Daily Challenge Comparison card", () => {
    const card = createDailyChallengeComparisonCard({
      playerScore: 420,
      targetScore: 350,
      challengerName: "נועה",
    });
    root.replaceChildren(card);
    expect(findUnhiddenDecorativeGlyphs(card)).toEqual([]);
    expect(card.textContent).toContain("•");
    expect(getAccessibleText(card)).not.toContain("•");
  });

  it("hides decorative medal, bullet, and gem glyphs in Results screen and Name Insights Card", () => {
    const room = createRoomState("RESA11Y", { country: "IL", hostPlays: true, roundsCount: 3 });
    room.phase = "results";
    room.round = 3; // Final round triggers 2x multiplier breakdown
    room.players["p1"] = {
      id: "p1",
      nickname: "אלון",
      score: 240,
      isBot: false,
      isHost: true,
      connected: true,
      streak: 1,
      validRounds: 1,
      firstPlaceCount: 1,
      bestRarityCount: 6,
      joinedMidRound: false,
    };
    room.players["p2"] = {
      id: "p2",
      nickname: "נועה",
      score: 180,
      isBot: false,
      isHost: false,
      connected: true,
      streak: 0,
      validRounds: 1,
      firstPlaceCount: 0,
      bestRarityCount: 10,
      joinedMidRound: false,
    };
    const roundResults: RoundResult[] = [
      {
        playerId: "p1",
        nickname: "אלון",
        submittedName: "עתליה",
        canonicalName: "עתליה",
        count: 6,
        source: "local_db",
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        multiplier: 2,
        points: 240,
        rarityPct: 99,
        rarityTier: getRarityTier(6),
      },
      {
        playerId: "p2",
        nickname: "נועה",
        submittedName: "נבו",
        canonicalName: "נבו",
        count: 10,
        source: "local_db",
        status: "valid",
        rank: 2,
        basePoints: 70,
        rarityBonus: 20,
        multiplier: 1,
        points: 90,
        rarityPct: 95,
        rarityTier: getRarityTier(10),
      },
    ];
    room.roundResults[3] = roundResults;

    const resultsView = createResultsScreen(room, "player", "p2", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);

    // Check multiplier + rarity bonus breakdown elements
    const breakdowns = root.querySelectorAll<HTMLElement>(
      '[data-multiplier-breakdown="true"], div.tabular-nums.text-violet-200[dir="ltr"]',
    );
    expect(breakdowns.length).toBe(2);
    for (const el of breakdowns) {
      expect(findUnhiddenDecorativeGlyphs(el)).toEqual([]);
      expect(el.textContent).toContain("💎");
      expect(getAccessibleText(el)).not.toContain("💎");
    }

    // Check Name Insights Card switcher pills & subtitle
    const insightsCard = root.querySelector<HTMLElement>("#winner-insights-card");
    expect(insightsCard).not.toBeNull();
    expect(findUnhiddenDecorativeGlyphs(insightsCard!)).toEqual([]);
    const switcherButtons = insightsCard!.querySelectorAll<HTMLButtonElement>(
      "button[data-winner-switch-index]",
    );
    expect(switcherButtons.length).toBe(2);
    expect(getAccessibleText(switcherButtons[0]!)).toBe("עתליה");
    expect(getAccessibleText(switcherButtons[1]!)).toBe("את/ה נבו");

    resultsView.dispose();
  });

  it("hides decorative gems, emojis, and bullets in Podium recap, highlight cards, and Name Insights Card", async () => {
    const room = createRoomState("PODA11Y", { country: "IL", hostPlays: true, roundsCount: 3 });
    room.phase = "podium";
    room.round = 2;
    room.players["p1"] = {
      id: "p1",
      nickname: "אלון",
      score: 220,
      isBot: false,
      isHost: true,
      connected: true,
      streak: 2,
      validRounds: 2,
      firstPlaceCount: 2,
      bestRarityCount: 6,
      joinedMidRound: false,
    };
    room.players["p2"] = {
      id: "p2",
      nickname: "נועה",
      score: 120,
      isBot: false,
      isHost: false,
      connected: true,
      streak: 0,
      validRounds: 2,
      firstPlaceCount: 0,
      bestRarityCount: 97354,
      joinedMidRound: false,
    };
    room.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "אלון",
        submittedName: "עתליה",
        canonicalName: "עתליה",
        count: 6,
        source: "local_db",
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityPct: 99,
        rarityTier: getRarityTier(6),
      },
      {
        playerId: "p2",
        nickname: "נועה",
        submittedName: "דוד",
        canonicalName: "דוד",
        count: 97354,
        source: "local_db",
        status: "valid",
        rank: 2,
        basePoints: 70,
        rarityBonus: 0,
        points: 70,
        rarityPct: 1,
        rarityTier: getRarityTier(97354),
      },
    ];
    room.rarestOverall = {
      name: "עתליה",
      count: 6,
      playerId: "p1",
      nickname: "אלון",
      round: 1,
    };
    room.mostCommonOverall = {
      name: "דוד",
      count: 97354,
      playerId: "p2",
      nickname: "נועה",
      round: 1,
    };
    room.mostConsistentPlayer = {
      playerId: "p1",
      nickname: "אלון",
      validRounds: 2,
      firstPlaceCount: 2,
      bestRarityCount: 6,
    };

    const podiumView = createPodiumScreen(room, "host", "p1", "https://namesis.app/", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podiumView.element);

    // Round recap accordion button rarest gem chip
    const recapTrigger = root.querySelector<HTMLElement>("#recap-round-trigger-1");
    expect(recapTrigger).not.toBeNull();
    expect(findUnhiddenDecorativeGlyphs(recapTrigger!)).toEqual([]);
    expect(recapTrigger!.textContent).toContain("💎");
    expect(getAccessibleText(recapTrigger!)).not.toContain("💎");

    // Highlight card subtitles (rarest, most common, most consistent)
    const highlightBodies = root.querySelectorAll<HTMLElement>(
      "article .space-y-0\\.5 .text-xs.text-slate-300",
    );
    expect(highlightBodies.length).toBe(3);
    for (const body of highlightBodies) {
      expect(findUnhiddenDecorativeGlyphs(body)).toEqual([]);
      expect(body.textContent).toContain("•");
      expect(getAccessibleText(body)).not.toContain("•");
    }

    // Open lazy Podium Name Insights Card and verify switcher pills + subtitle
    const inspectBtn = root.querySelector<HTMLButtonElement>(
      'button[data-podium-highlight-inspect="rarest"]',
    );
    expect(inspectBtn).not.toBeNull();
    inspectBtn!.click();
    await vi.waitFor(() => {
      expect(
        root.querySelector("#podium-insights-slot button[data-winner-switch-index]"),
      ).not.toBeNull();
    });
    const insightsSlot = root.querySelector<HTMLElement>("#podium-insights-slot")!;
    expect(findUnhiddenDecorativeGlyphs(insightsSlot)).toEqual([]);
    const pills = insightsSlot.querySelectorAll<HTMLButtonElement>(
      "button[data-winner-switch-index]",
    );
    expect(pills.length).toBe(2);
    expect(getAccessibleText(pills[0]!)).toBe("עתליה");
    expect(getAccessibleText(pills[1]!)).toBe("דוד");

    podiumView.dispose?.();
  });

  it("supports structured DomChild chipLabel and subtitleDetail in createNameInsightsCard", () => {
    const card = createNameInsightsCard({
      candidates: [
        {
          name: "עתליה",
          playerNames: ["אלון"],
          isWinner: true,
          chipLabel: [decorativeIcon("🥇"), " ", "עתליה"],
          subtitleDetail: "הוגש ע״י אלון",
        },
        {
          name: "נועה",
          playerNames: ["שחק"],
          chipLabel: ["את/ה", " ", decorativeSeparator(""), " ", "נועה"],
          subtitleDetail: "הוגש ע״י שחק",
        },
      ],
      loader: async () => null,
    });
    root.replaceChildren(card.element);
    expect(findUnhiddenDecorativeGlyphs(card.element)).toEqual([]);
    card.dispose();
  });

  it("hides decorative emojis in How to Play modal across Hebrew (RTL) and English (LTR)", async () => {
    const heModal = openHowToPlayModal(root, undefined, "IL");
    try {
      expect(findUnhiddenDecorativeGlyphs(heModal.element)).toEqual([]);
      expect(getAccessibleText(heModal.element)).toContain("נזהרים מכפילויות");
      expect(getAccessibleText(heModal.element)).not.toContain("💥");
      expect(getAccessibleText(heModal.element)).not.toContain("💎");
      expect(getAccessibleText(heModal.element)).not.toContain("😅");
      expect(getAccessibleText(heModal.element)).not.toContain("✨");
    } finally {
      heModal.close();
    }

    await setLocale("en");
    const enModal = openHowToPlayModal(root, undefined, "US");
    try {
      expect(findUnhiddenDecorativeGlyphs(enModal.element)).toEqual([]);
      expect(getAccessibleText(enModal.element)).toContain("Watch Out for Duplicates");
      expect(getAccessibleText(enModal.element)).toContain("Earn Points & Diamonds");
      expect(getAccessibleText(enModal.element)).not.toContain("💥");
      expect(getAccessibleText(enModal.element)).not.toContain("💎");
    } finally {
      enModal.close();
    }
  });

  it("hides decorative chili peppers and ready checkmarks in Lobby screen across HE and EN", async () => {
    const buildRoom = () => {
      const room = createRoomState("LOBA11", {
        country: "IL",
        hostPlays: true,
        constraintMode: "spicy",
      });
      room.players["p1"] = {
        id: "p1",
        nickname: "אלון",
        score: 0,
        isBot: false,
        isHost: true,
        connected: true,
        ready: true,
        streak: 0,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
        joinedMidRound: false,
      };
      room.players["p2"] = {
        id: "p2",
        nickname: "נועה",
        score: 0,
        isBot: false,
        isHost: false,
        connected: true,
        ready: true,
        streak: 0,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
        joinedMidRound: false,
      };
      return room;
    };

    const lobbyCallbacks = {
      onUpdateSettings: vi.fn(),
      onStartGame: vi.fn(),
      onAddBot: vi.fn(),
      onRemoveBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onNotify: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onToggleReady: vi.fn(),
    };

    // Host view with Spicy mode & Custom drawer
    const hostLobby = createLobbyScreen(
      buildRoom(),
      "host",
      "p1",
      "ready",
      "https://namesis.app/",
      "אלון",
      lobbyCallbacks,
    );
    root.replaceChildren(hostLobby.element);
    expect(findUnhiddenDecorativeGlyphs(hostLobby.element, CATALOG_DECORATIVE_GLYPH_RE)).toEqual(
      [],
    );
    const spicyBtn = root.querySelector<HTMLButtonElement>("#btn-mode-spicy");
    expect(spicyBtn?.textContent).toContain("🌶️");
    expect(getAccessibleText(spicyBtn!)).toBe("חריף");
    const readyBadge = root.querySelector<HTMLElement>('[data-ready-badge="true"]');
    expect(readyBadge?.textContent).toBe("✓ מוכן");
    expect(getAccessibleText(readyBadge!)).toBe("מוכן");
    hostLobby.dispose?.();

    // Guest view in English with Spicy mode badge
    await setLocale("en");
    const guestLobby = createLobbyScreen(
      buildRoom(),
      "player",
      "p2",
      "ready",
      "https://namesis.app/",
      "אלון",
      lobbyCallbacks,
    );
    root.replaceChildren(guestLobby.element);
    expect(findUnhiddenDecorativeGlyphs(guestLobby.element, CATALOG_DECORATIVE_GLYPH_RE)).toEqual(
      [],
    );
    const guestModeBadge = root.querySelector<HTMLElement>("#guest-mode-badge");
    expect(guestModeBadge?.textContent).toContain("🌶️");
    expect(getAccessibleText(guestModeBadge!)).toBe("Spicy Mode");
    guestLobby.dispose?.();
  });

  it("hides decorative lock icon in Input screen locked guess heading", () => {
    const room = createRoomState("INPA11", { country: "IL", hostPlays: true });
    room.phase = "input";
    room.round = 1;
    room.players["p1"] = {
      id: "p1",
      nickname: "אלון",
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
    room.submittedPlayerIds = ["p1"];
    const inputView = createInputScreen(room, "host", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.replaceChildren(inputView.element);
    expect(findUnhiddenDecorativeGlyphs(inputView.element, CATALOG_DECORATIVE_GLYPH_RE)).toEqual(
      [],
    );
    const heading = root.querySelector<HTMLElement>("h2");
    expect(heading?.textContent).toContain("🔒");
    expect(getAccessibleText(heading!)).toBe("הניחוש נשלח!");
    inputView.dispose();
  });

  it("renders a single hidden Check icon without duplicate checkmark in ImportedPresetBanner and hides SoloCareerStrip glyphs", async () => {
    const banner = createImportedPresetBanner({
      preset: {
        name: "חבילה שיתופית",
        country: "IL",
        ruleIds: ["starts_aleph", "unisex"],
      },
      alreadySaved: true,
      onHost: vi.fn(),
      onDismiss: vi.fn(),
    });
    root.replaceChildren(banner);
    expect(findUnhiddenDecorativeGlyphs(banner, CATALOG_DECORATIVE_GLYPH_RE)).toEqual([]);
    const savedBtn = root.querySelector<HTMLButtonElement>("#btn-save-imported-preset");
    expect(savedBtn).not.toBeNull();
    expect(savedBtn!.querySelectorAll("svg[aria-hidden='true']")).toHaveLength(1);
    expect(savedBtn!.textContent).not.toContain("✓");
    expect(getAccessibleText(savedBtn!)).toBe("נשמר בפריסטים שלי");

    await setLocale("en");
    const strip = createSoloCareerStrip(
      {
        version: 1,
        gamesPlayed: 5,
        wins: 4,
        bestScore: 520,
        currentStreak: 3,
        bestStreak: 3,
        rarestName: { name: "Atalya", count: 6 },
        updatedAt: Date.now(),
      },
      {
        id: "solo-a11y-strip",
        country: "IL",
        isNewBestScore: true,
        isNewRarestName: true,
      },
    );
    root.replaceChildren(strip);
    expect(findUnhiddenDecorativeGlyphs(strip)).toEqual([]);
    const streakPill = strip.querySelector<HTMLElement>('[data-stat="current-streak"]');
    expect(streakPill?.textContent).toBe("3 Streak 🔥");
    expect(getAccessibleText(streakPill!)).toBe("3 Streak");
  });

  it("renders clean Podium highlight card headers with a single hidden Lucide icon each and zero unhidden glyphs on Results/Podium", async () => {
    await setLocale("en");
    const room = createRoomState("FULA11", { country: "IL", hostPlays: true, roundsCount: 3 });
    room.phase = "results";
    room.round = 3;
    room.players["p1"] = {
      id: "p1",
      nickname: "Alex",
      score: 120,
      isBot: false,
      isHost: true,
      connected: true,
      streak: 2,
      validRounds: 1,
      firstPlaceCount: 1,
      bestRarityCount: 6,
      joinedMidRound: false,
    };
    room.players["p2"] = {
      id: "p2",
      nickname: "Sam",
      score: 0,
      isBot: false,
      isHost: false,
      connected: true,
      ready: true,
      streak: 0,
      validRounds: 0,
      firstPlaceCount: 0,
      bestRarityCount: null,
      joinedMidRound: false,
    };
    room.players["p3"] = {
      id: "p3",
      nickname: "Jordan",
      score: 0,
      isBot: false,
      isHost: false,
      connected: true,
      streak: 0,
      validRounds: 0,
      firstPlaceCount: 0,
      bestRarityCount: null,
      joinedMidRound: false,
    };
    room.roundResults[3] = [
      {
        playerId: "p1",
        nickname: "Alex",
        submittedName: "עתליה",
        canonicalName: "עתליה",
        count: 6,
        source: "local_db",
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityPct: 99,
        rarityTier: getRarityTier(6),
      },
      {
        playerId: "p2",
        nickname: "Sam",
        submittedName: "דוד",
        canonicalName: "דוד",
        count: 0,
        source: "local_db",
        status: "duplicate",
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityPct: 0,
        rarityTier: null,
      },
      {
        playerId: "p3",
        nickname: "Jordan",
        submittedName: "דוד",
        canonicalName: "דוד",
        count: 0,
        source: "local_db",
        status: "duplicate",
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityPct: 0,
        rarityTier: null,
      },
    ];

    const resultsView = createResultsScreen(room, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);
    expect(findUnhiddenDecorativeGlyphs(resultsView.element, CATALOG_DECORATIVE_GLYPH_RE)).toEqual(
      [],
    );
    const rankBadge = root.querySelector<HTMLElement>('[data-rank-badge="true"]');
    expect(rankBadge?.textContent).toBe("🥇 1st Place");
    expect(getAccessibleText(rankBadge!)).toBe("1st Place");
    const nextBtn = root.querySelector<HTMLButtonElement>("#btn-next-round");
    expect(nextBtn?.textContent).not.toContain("🏆");
    expect(nextBtn?.querySelectorAll("svg[aria-hidden='true']")).toHaveLength(1);
    resultsView.dispose();

    room.phase = "podium";
    room.rarestOverall = { name: "עתליה", count: 6, playerId: "p1", nickname: "Alex", round: 1 };
    room.mostCommonOverall = null;
    room.totalDuplicateCollisions = 1;
    room.mostConsistentPlayer = {
      playerId: "p1",
      nickname: "Alex",
      validRounds: 1,
      firstPlaceCount: 1,
      bestRarityCount: 6,
    };

    const podiumView = createPodiumScreen(room, "host", "p1", "https://namesis.app/", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podiumView.element);
    expect(findUnhiddenDecorativeGlyphs(podiumView.element, CATALOG_DECORATIVE_GLYPH_RE)).toEqual(
      [],
    );
    const highlightArticles = Array.from(root.querySelectorAll<HTMLElement>("article")).slice(-3);
    expect(highlightArticles).toHaveLength(3);
    expect(getAccessibleText(highlightArticles[0]!)).toContain("Rarest Name");
    expect(highlightArticles[0]!.textContent).not.toContain("💎");
    expect(getAccessibleText(highlightArticles[1]!)).toContain("Game Telepathy");
    expect(highlightArticles[1]!.textContent).not.toContain("💥");
    expect(getAccessibleText(highlightArticles[2]!)).toContain("Most Consistent");
    expect(highlightArticles[2]!.textContent).not.toContain("🎯");
    podiumView.dispose?.();
  });
});
