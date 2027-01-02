// @vitest-environment jsdom
/**
 * Unit tests for inline Name Insights trivia sharing:
 * - Hebrew & English trivia formatting for IL (CBS 1949–2024) and US (SSA 1880–2025)
 * - Share URL sanitization (stripping room codes, untrusted query params, and hashes)
 * - Opt-in share footer lifecycle (loading, error, offline, empty, candidate switch, dispose)
 * - Results & Podium wiring with strict Daily Challenge spoiler safety & smart auto-advance pause
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANONICAL_ORIGIN } from "@/config/site";
import {
  IL_INSIGHTS_ATTRIBUTION,
  type NameInsights,
  US_INSIGHTS_ATTRIBUTION,
} from "@/data/nameInsights";
import { createRoomState } from "@/engine/room";
import { ensureDeferredEnglishCatalog, resetI18nForTests, setLocale, t } from "@/i18n";
import type { CountryCode, Player, RoomState } from "@/types";
import { formatNameInsightsTrivia } from "@/ui/share/shareSummary";
import { createNameInsightsCard } from "./components/nameInsights/nameInsightsCard";
import { createPodiumScreen } from "./screens/podium";
import { createResultsScreen } from "./screens/results";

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

async function flushMicrotasks(turns = 10): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function makeIlInsights(overrides: Partial<NameInsights> = {}): NameInsights {
  return {
    name: "אורי",
    country: "IL",
    total: 12_480,
    gender: { male: 7_987, female: 4_493 },
    sectors: { jewish: 12_300, muslim: 120, christian: 40, druze: 20 },
    decades: [
      { label: "שנות ה-50", shortLabel: "50׳", startYear: 1949, endYear: 1959, count: 400 },
      { label: "שנות ה-2010", shortLabel: "2010׳", startYear: 2010, endYear: 2019, count: 4_120 },
      { label: "2020–2024", shortLabel: "2020+", startYear: 2020, endYear: 2024, count: 2_300 },
    ],
    peakYear: 2019,
    peakYearCount: 614,
    attribution: IL_INSIGHTS_ATTRIBUTION,
    ...overrides,
  };
}

function makeUsInsights(overrides: Partial<NameInsights> = {}): NameInsights {
  return {
    name: "Zephaniah",
    country: "US",
    total: 4_321,
    gender: { male: 4_200, female: 121 },
    decades: [
      { label: "1880s", shortLabel: "1880s", startYear: 1880, endYear: 1889, count: 12 },
      { label: "2010s", shortLabel: "2010s", startYear: 2010, endYear: 2019, count: 1_850 },
      { label: "2020–2025", shortLabel: "2020s", startYear: 2020, endYear: 2025, count: 1_240 },
    ],
    peakYear: 2021,
    peakYearCount: 318,
    attribution: US_INSIGHTS_ATTRIBUTION,
    ...overrides,
  };
}

function makePlayer(overrides: Partial<Player> = {}): Player {
  return {
    id: overrides.id ?? "p1",
    nickname: overrides.nickname ?? "יעל",
    score: overrides.score ?? 120,
    isBot: overrides.isBot ?? false,
    isHost: overrides.isHost ?? false,
    connected: overrides.connected ?? true,
    joinedMidRound: overrides.joinedMidRound ?? false,
    streak: overrides.streak ?? 1,
    validRounds: overrides.validRounds ?? 2,
    firstPlaceCount: overrides.firstPlaceCount ?? 1,
    bestRarityCount: overrides.bestRarityCount ?? 500,
  };
}

function makeResultsRoom(country: CountryCode = "IL"): RoomState {
  const room = createRoomState("RES77", { hostPlays: true, country, resultsAutoAdvanceSec: 15 });
  room.phase = "results";
  room.round = 1;
  room.players.p1 = makePlayer({ id: "p1", nickname: "יעל", isHost: true, score: 100 });
  room.players.p2 = makePlayer({ id: "p2", nickname: "דני", isHost: false, score: 70 });
  room.roundResults[1] = [
    {
      playerId: "p1",
      nickname: "יעל",
      submittedName: country === "US" ? "Zephaniah" : "אורי",
      canonicalName: country === "US" ? "Zephaniah" : "אורי",
      count: 120,
      status: "valid",
      rank: 1,
      points: 100,
      basePoints: 100,
      rarityBonus: 0,
      rarityTier: "rare",
      rarityPct: 0.1,
      source: "local_db",
    },
    {
      playerId: "p2",
      nickname: "דני",
      submittedName: country === "US" ? "Liam" : "נועם",
      canonicalName: country === "US" ? "Liam" : "נועם",
      count: 500,
      status: "valid",
      rank: 2,
      points: 70,
      basePoints: 70,
      rarityBonus: 0,
      rarityTier: "rare",
      rarityPct: 0.4,
      source: "local_db",
    },
  ];
  return room;
}

function makePodiumRoom(country: CountryCode = "IL"): RoomState {
  const room = createRoomState("POD77", { hostPlays: true, country });
  room.phase = "podium";
  room.players.p1 = makePlayer({ id: "p1", nickname: "יעל", isHost: true, score: 240 });
  room.players.p2 = makePlayer({ id: "p2", nickname: "דני", isHost: false, score: 180 });
  room.rarestOverall = {
    name: country === "US" ? "Zephaniah" : "אורי",
    count: 120,
    playerId: "p1",
    nickname: "יעל",
    round: 1,
  };
  room.mostCommonOverall = {
    name: country === "US" ? "Liam" : "נועם",
    count: 50_000,
    playerId: "p2",
    nickname: "דני",
    round: 2,
  };
  return room;
}

describe("formatNameInsightsTrivia", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    resetI18nForTests();
  });

  afterEach(() => {
    resetI18nForTests();
    vi.restoreAllMocks();
  });

  it("formats IL (CBS 1949–2024) trivia in Hebrew and sanitizes room/untrusted query params", () => {
    const result = formatNameInsightsTrivia(makeIlInsights(), {
      country: "IL",
      locale: "he",
      shareUrl: "https://namesis.app/?room=ABCDE&utm_source=leak&token=secret#private",
    });

    expect(result.title).toBe("Namesis — \u2068אורי\u2069");
    expect(result.url).toBe("https://namesis.app/");
    expect(result.text).toContain("אורי");
    expect(result.text).toContain("12,480");
    expect(result.text).toContain("למ״ס 1949–2024");
    expect(result.text).toContain("2019");
    expect(result.text).toContain("614");
    expect(result.text).toContain("https://namesis.app/");
    expect(result.text).not.toContain("ABCDE");
    expect(result.text).not.toContain("utm_source");
    expect(result.text).not.toContain("#private");
    expect(result.fallbackText).toBe(result.text);
  });

  it("formats IL (CBS 1949–2024) trivia in English with clean lang parameter", async () => {
    await setLocale("en");
    await ensureDeferredEnglishCatalog();

    const result = formatNameInsightsTrivia(makeIlInsights({ name: "Ori" }), {
      country: "IL",
      locale: "en",
      shareUrl: "https://namesis.app/?room=XYZ12&foo=bar#hash",
    });

    expect(result.title).toBe("Namesis — \u2068Ori\u2069");
    expect(result.url).toBe("https://namesis.app/?lang=en");
    expect(result.text).toContain(
      "12,480 people in Israel are named \u2068Ori\u2069 (CBS 1949–2024).",
    );
    expect(result.text).toContain("Peak year: 2019 (614)");
    expect(result.text).toContain("https://namesis.app/?lang=en");
    expect(result.text).not.toContain("XYZ12");
  });

  it("formats US (SSA 1880–2025) trivia in English and Hebrew with clean country/locale URLs", async () => {
    await setLocale("en");
    await ensureDeferredEnglishCatalog();

    const enResult = formatNameInsightsTrivia(makeUsInsights(), {
      country: "US",
      locale: "en",
      shareUrl: "https://namesis.app/?room=US123&secret=1",
    });

    expect(enResult.url).toBe("https://namesis.app/?country=US");
    expect(enResult.text).toContain(
      "4,321 U.S. births were named \u2068Zephaniah\u2069 (SSA 1880–2025).",
    );
    expect(enResult.text).toContain("Peak year: 2021 (318)");
    expect(enResult.text).not.toContain("US123");

    const heResult = formatNameInsightsTrivia(makeUsInsights(), {
      country: "US",
      locale: "he",
      shareUrl: "javascript:alert(1)",
    });

    expect(heResult.url).toBe(`${CANONICAL_ORIGIN}/?country=US&lang=he`);
    expect(heResult.text).toContain("Zephaniah");
    expect(heResult.text).toContain("4,321");
    expect(heResult.text).toContain("SSA 1880–2025");
    expect(heResult.text).toContain("2021");
    expect(heResult.text).toContain("318");
  });

  it("omits peak year when null and omits peak count when peakYearCount <= 0", async () => {
    await setLocale("en");
    await ensureDeferredEnglishCatalog();

    const withoutPeak = formatNameInsightsTrivia(
      makeIlInsights({ name: "Ori", peakYear: null, peakYearCount: 0 }),
      { country: "IL", locale: "en", shareUrl: "https://namesis.app/" },
    );
    expect(withoutPeak.text).not.toContain("Peak year");

    const yearOnly = formatNameInsightsTrivia(
      makeIlInsights({ name: "Ori", peakYear: 2018, peakYearCount: 0 }),
      { country: "IL", locale: "en", shareUrl: "https://namesis.app/" },
    );
    expect(yearOnly.text).toContain("Peak year: 2018");
    expect(yearOnly.text).not.toContain("(0)");
  });
});

describe("createNameInsightsCard inline share footer", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    resetI18nForTests();
    root = document.createElement("div");
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetI18nForTests();
    document.body.replaceChildren();
  });

  it("does not render share footer by default when allowShare is omitted or false", async () => {
    const handle = createNameInsightsCard({
      candidates: [{ name: "אורי", playerNames: ["יעל"], isWinner: true }],
      loader: async () => makeIlInsights(),
    });
    root.appendChild(handle.element);
    await flushMicrotasks();

    expect(handle.element.querySelector('[data-insights-share-footer="true"]')).toBeNull();
    expect(handle.element.querySelector('[data-share-action-row="true"]')).toBeNull();
    handle.dispose();
  });

  it("hides share footer during loading, error, offline, and empty states, and shows it on valid load", async () => {
    let resolveLoad!: (value: NameInsights | null) => void;
    let mode: "pending" | "error" | "offline" | "empty" | "valid" = "pending";
    let isOffline = false;

    const handle = createNameInsightsCard({
      candidates: [
        { name: "אורי", playerNames: ["יעל"], isWinner: true },
        { name: "נועם", playerNames: ["דני"] },
      ],
      allowShare: true,
      isOffline: () => isOffline,
      loader: async (name) => {
        if (mode === "pending") {
          return new Promise<NameInsights | null>((res) => {
            resolveLoad = res;
          });
        }
        if (mode === "error" || mode === "offline") {
          throw new Error("shard failed");
        }
        if (mode === "empty") {
          return null;
        }
        return makeIlInsights({ name });
      },
    });
    root.appendChild(handle.element);

    const footer = handle.element.querySelector<HTMLElement>('[data-insights-share-footer="true"]');
    expect(footer).not.toBeNull();
    // Loading state -> hidden
    expect(footer?.hidden).toBe(true);

    // Valid load -> visible
    resolveLoad(makeIlInsights({ name: "אורי" }));
    await flushMicrotasks();
    expect(footer?.hidden).toBe(false);

    // Error state -> hidden
    mode = "error";
    isOffline = false;
    handle.selectName("נועם");
    await flushMicrotasks();
    expect(footer?.hidden).toBe(true);

    // Offline error state -> hidden
    mode = "offline";
    isOffline = true;
    handle.selectName("אורי");
    await flushMicrotasks();
    expect(footer?.hidden).toBe(true);

    // Empty state -> hidden
    mode = "empty";
    isOffline = false;
    handle.selectName("נועם");
    await flushMicrotasks();
    expect(footer?.hidden).toBe(true);

    handle.dispose();
  });

  it("updates share payload when switching candidates, enforces 44px touch targets & noopener,noreferrer, and cleans up timers on dispose()", async () => {
    vi.useFakeTimers();
    await setLocale("en");
    await ensureDeferredEnglishCatalog();

    const openSpy = vi.spyOn(window, "open").mockReturnValue({} as Window);
    const writeText = vi.fn<(text: string) => Promise<void>>(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    Object.defineProperty(navigator, "share", {
      configurable: true,
      value: undefined,
    });

    const onNotify = vi.fn();
    const onShareAction = vi.fn();
    let resolveSecond!: (value: NameInsights | null) => void;

    const handle = createNameInsightsCard({
      id: "test-insights-card",
      candidates: [
        { name: "Ori", playerNames: ["Yael"], isWinner: true },
        { name: "Noam", playerNames: ["Dan"] },
      ],
      country: "IL",
      allowShare: true,
      shareUrl: "https://namesis.app/?room=LEAK1",
      onNotify,
      onShareAction,
      loader: async (name) => {
        if (name === "Ori") {
          return makeIlInsights({ name: "Ori", total: 12_480, peakYear: 2019, peakYearCount: 614 });
        }
        return new Promise<NameInsights | null>((res) => {
          resolveSecond = res;
        });
      },
    });
    root.appendChild(handle.element);
    await flushMicrotasks();

    const footer = handle.element.querySelector<HTMLElement>('[data-insights-share-footer="true"]');
    expect(footer?.hidden).toBe(false);

    // Check touch targets and ARIA labels
    const buttons = Array.from(
      handle.element.querySelectorAll<HTMLButtonElement>('[data-share-action-row="true"] button'),
    );
    expect(buttons).toHaveLength(4);
    for (const btn of buttons) {
      expect(btn.className).toContain("min-h-[44px]");
      expect(btn.className).toContain("min-w-[44px]");
      expect(btn.getAttribute("aria-label")?.trim().length).toBeGreaterThan(0);
    }

    // Click WhatsApp for Ori
    const waBtn = handle.element.querySelector<HTMLButtonElement>(
      "#test-insights-card-share-whatsapp",
    );
    waBtn?.click();
    expect(onShareAction).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith(
      expect.stringMatching(/^https:\/\/wa\.me\/\?text=/),
      "_blank",
      "noopener,noreferrer",
    );
    const firstWaUrl = openSpy.mock.calls[0]?.[0] as string;
    const firstDecoded = decodeURIComponent(firstWaUrl.slice("https://wa.me/?text=".length));
    expect(firstDecoded).toContain("Ori");
    expect(firstDecoded).toContain("12,480");
    expect(firstDecoded).not.toContain("LEAK1");

    // Switch candidate -> footer hides while loading
    handle.selectName("Noam");
    expect(footer?.hidden).toBe(true);

    // Finish loading Noam -> footer reappears with updated payload
    resolveSecond(
      makeIlInsights({ name: "Noam", total: 18_920, peakYear: 2016, peakYearCount: 742 }),
    );
    await flushMicrotasks();
    expect(footer?.hidden).toBe(false);

    const copyBtn = handle.element.querySelector<HTMLButtonElement>(
      "#test-insights-card-share-primary",
    );
    copyBtn?.click();
    await flushMicrotasks();
    expect(onShareAction).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedText = writeText.mock.calls[0]?.[0] ?? "";
    expect(copiedText).toContain("Noam");
    expect(copiedText).toContain("18,920");
    expect(copiedText).not.toContain("Ori");
    expect(onNotify).toHaveBeenCalledWith(t("iShOk"));
    expect(copyBtn?.dataset.copied).toBe("true");

    // Dispose cleans up the copy reset timer so advancing timers does not mutate the button
    handle.dispose();
    vi.advanceTimersByTime(5000);
    expect(copyBtn?.dataset.copied).toBe("true");
  });
});

describe("Results & Podium Daily Challenge spoiler safety and smart pause wiring", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    resetI18nForTests();
    root = document.createElement("div");
    document.body.replaceChildren(root);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetI18nForTests();
    document.body.replaceChildren();
  });

  it("enables share footer on Solo/Party Results and triggers smart auto-advance pause on share click", async () => {
    const onSmartPauseAutoAdvance = vi.fn();
    const onNotify = vi.fn();
    vi.spyOn(window, "open").mockReturnValue({} as Window);

    const view = createResultsScreen(
      makeResultsRoom("IL"),
      "host",
      "p1",
      new Map(),
      {
        onNextRound: vi.fn(),
        onPlayCue: vi.fn(),
        onSmartPauseAutoAdvance,
        onNotify,
      },
      {
        soloMode: true,
        dailyChallenge: false,
        skipReveal: true,
        shareUrl: "https://namesis.app/?room=RES77",
      },
    );
    root.appendChild(view.element);
    await flushMicrotasks(20);

    const card = view.element.querySelector("#winner-insights-card");
    expect(card).not.toBeNull();
    const footer = card?.querySelector<HTMLElement>('[data-insights-share-footer="true"]');
    expect(footer).not.toBeNull();
    expect(footer?.hidden).toBe(false);

    const waBtn = card?.querySelector<HTMLButtonElement>("#winner-insights-card-share-whatsapp");
    waBtn?.click();
    expect(onSmartPauseAutoAdvance).toHaveBeenCalledWith("insights");
    view.dispose();
  });

  it("never renders share footer on Daily Challenge Results", async () => {
    const view = createResultsScreen(
      makeResultsRoom("IL"),
      "host",
      "p1",
      new Map(),
      {
        onNextRound: vi.fn(),
        onPlayCue: vi.fn(),
      },
      {
        soloMode: true,
        dailyChallenge: true,
        skipReveal: true,
        shareUrl: "https://namesis.app/",
      },
    );
    root.appendChild(view.element);
    await flushMicrotasks(20);

    const card = view.element.querySelector("#winner-insights-card");
    expect(card).not.toBeNull();
    expect(card?.querySelector('[data-insights-share-footer="true"]')).toBeNull();
    expect(card?.querySelector('[data-share-action-row="true"]')).toBeNull();
    view.dispose();
  });

  it("enables share footer on Solo/Party Podium insights and hides it completely on Daily Podium", async () => {
    // Non-daily Podium
    const soloView = createPodiumScreen(
      makePodiumRoom("IL"),
      "host",
      "p1",
      "https://namesis.app/?room=POD77",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
      {
        soloMode: true,
        dailyChallenge: null,
        suppressCelebration: true,
      },
    );
    root.appendChild(soloView.element);
    const soloInspectBtn = soloView.element.querySelector<HTMLButtonElement>(
      "[data-podium-highlight-inspect]",
    );
    soloInspectBtn?.click();
    await flushMicrotasks(20);

    const soloCard = soloView.element.querySelector("#podium-insights-card");
    expect(soloCard).not.toBeNull();
    const soloFooter = soloCard?.querySelector<HTMLElement>('[data-insights-share-footer="true"]');
    expect(soloFooter).not.toBeNull();
    expect(soloFooter?.hidden).toBe(false);
    soloView.dispose?.();

    // Daily Challenge Podium
    root.replaceChildren();
    const dailyView = createPodiumScreen(
      makePodiumRoom("IL"),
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
        dailyChallenge: {
          puzzleNumber: 42,
          dateKey: "2026-12-31",
          score: 380,
          streak: 3,
          bestStreak: 5,
          rounds: ["legendary", "rare", "rare", "rare", "miss"],
        },
        suppressCelebration: true,
      },
    );
    root.appendChild(dailyView.element);
    const dailyInspectBtn = dailyView.element.querySelector<HTMLButtonElement>(
      "[data-podium-highlight-inspect]",
    );
    dailyInspectBtn?.click();
    await flushMicrotasks(20);

    const dailyCard = dailyView.element.querySelector("#podium-insights-card");
    expect(dailyCard).not.toBeNull();
    expect(dailyCard?.querySelector('[data-insights-share-footer="true"]')).toBeNull();
    expect(dailyCard?.querySelector('[data-share-action-row="true"]')).toBeNull();
    dailyView.dispose?.();
  });
});
