/**
 * DOM regression guard verifying that decorative emojis, flags, bullets, and pipe dividers
 * across audited UI modules are wrapped in `aria-hidden="true"` containers (WCAG 2.2 SC 1.1.1).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { getRarityTier } from "@/engine/scoring";
import { resetI18nForTests, setLocale } from "@/i18n";
import { loadDailyChallengeState } from "@/network/storage";
import type { RoundResult } from "@/types";
import { mountNamesisApp } from "./app";
import { createDailyChallengeComparisonCard } from "./components/dailyChallengeComparison";
import { createNameInsightsCard } from "./components/nameInsightsCard";
import { decorativeIcon, decorativeSeparator } from "./dom";
import { openDailyHubModal } from "./modals";
import { createHomeScreen } from "./screens/home";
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
 * - Decorative emojis used in UI chrome (`💎`, `🥇`, `🥈`, `🥉`, `😅`)
 */
const DECORATIVE_GLYPH_RE = /•|\||[\u{1F1E6}-\u{1F1FF}]{2}|💎|🥇|🥈|🥉|😅/u;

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

function findUnhiddenDecorativeGlyphs(root: Element): UnhiddenDecorativeViolation[] {
  const violations: UnhiddenDecorativeViolation[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current) {
    const text = current.textContent ?? "";
    if (text && !isHiddenFromAt(current.parentNode)) {
      const match = DECORATIVE_GLYPH_RE.exec(text);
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
});
