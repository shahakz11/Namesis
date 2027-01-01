import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NAMES_DB } from "@/data/namesDb";
import { getLoadedNamesDb } from "@/data/namesMeta";
import { createNameDatabase, loadNameDatabaseForCountry } from "@/engine/database";
import { createRoomState } from "@/engine/room";
import { scoreRound } from "@/engine/scoring";
import { createClientTransport } from "@/network/clientTransport";
import { saveHostSession } from "@/network/matchRecorder";
import { clearPlayerSession, savePlayerSession } from "@/network/storage/sessions";
import type { RoomState, RoundResult } from "@/types";
import { installUiTestLifecycle, makePlayer } from "../../tests/helpers/uiTestHarness";
import { getActiveAnnouncerElement } from "./announcer";
import { mountNamesisApp } from "./app";
import { openExitConfirmModal, openHowToPlayModal } from "./modals";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";
import { createResultsScreen } from "./screens/results";

vi.mock("../data/nameInsights", async () => {
  const { createNameInsightsMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createNameInsightsMockModule();
});

vi.mock("@/data/namesMeta", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/data/namesMeta")>();
  return {
    ...actual,
    getLoadedNamesDb: vi.fn(actual.getLoadedNamesDb),
  };
});

vi.mock("@/engine/database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/engine/database")>();
  return {
    ...actual,
    createNameDatabase: vi.fn(actual.createNameDatabase),
    loadDefaultNameDatabase: vi.fn(actual.loadDefaultNameDatabase),
    loadNameDatabaseForCountry: vi.fn(actual.loadNameDatabaseForCountry),
  };
});

vi.mock("@/engine/scoring", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/engine/scoring")>();
  return {
    ...actual,
    scoreRound: vi.fn(actual.scoreRound),
  };
});

vi.mock("@/network/hostTransport", async () => {
  const { createHostTransportMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createHostTransportMockModule();
});

vi.mock("@/network/clientTransport", async () => {
  const { createClientTransportMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createClientTransportMockModule();
});

installUiTestLifecycle();

describe("Results Screen Post-Reveal Gating & Polish", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    root.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  function makeStandardResultsRoom(): RoomState {
    const room = createRoomState("GATE1", { hostPlays: false, roundsCount: 5 });
    room.phase = "results";
    room.round = 1;
    room.players["p1"] = makePlayer({
      id: "p1",
      nickname: "יעל",
      score: 120,
      firstPlaceCount: 1,
      validRounds: 1,
      bestRarityCount: 9,
    });
    room.players["p2"] = makePlayer({
      id: "p2",
      nickname: "תומר",
      score: 75,
      validRounds: 1,
      bestRarityCount: 42180,
    });
    room.players["p3"] = makePlayer({ id: "p3", nickname: "דנה", score: 0 });
    room.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "יעל",
        submittedName: "עתליה",
        canonicalName: "עתליה",
        count: 9,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
        rarityPct: 92,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "תומר",
        submittedName: "דניאל",
        canonicalName: "דניאל",
        count: 42180,
        status: "valid",
        rank: 2,
        basePoints: 75,
        rarityBonus: 0,
        points: 75,
        rarityTier: "mainstream",
        rarityPct: 20,
        source: "local_db",
      },
      {
        playerId: "p3",
        nickname: "דנה",
        submittedName: "",
        canonicalName: "",
        count: 0,
        status: "no_submission",
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityTier: null,
        rarityPct: 0,
        source: "local_db",
      },
    ];
    return room;
  }

  it("gates gemBanner, #winner-insights-card, leaderboardCard, and #btn-next-round until Beat 3 finishes", async () => {
    vi.useFakeTimers();
    const { preloadNameInsights } = await import("../data/nameInsights");
    vi.mocked(preloadNameInsights).mockClear();

    const onNextRound = vi.fn();
    const room = makeStandardResultsRoom();
    const resultsView = createResultsScreen(room, "host", "p1", new Map(), {
      onNextRound,
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);

    // Preload still runs immediately on mount
    expect(preloadNameInsights).toHaveBeenCalledTimes(1);

    const postReveal = root.querySelector<HTMLElement>("#post-reveal-sections")!;
    const actionBar = root.querySelector<HTMLElement>("#results-action-bar")!;
    const gemBanner = root.querySelector<HTMLElement>("#gem-bonus-banner")!;
    const insightsCard = root.querySelector<HTMLElement>("#winner-insights-card")!;
    const leaderboardCard = root.querySelector<HTMLElement>("#leaderboard-card")!;
    const nextRoundBtn = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    const pendingHint = root.querySelector<HTMLElement>("#reveal-pending-hint")!;
    const skipBtn = root.querySelector<HTMLButtonElement>("#btn-skip-reveal")!;

    // At t=0, post-reveal sections and #results-action-bar (including #btn-next-round) are hidden and aria-hidden
    expect(skipBtn.textContent).toContain("דלג על האנימציה");
    expect(skipBtn.hidden).toBe(false);
    expect(pendingHint.hidden).toBe(false);
    expect(postReveal.hidden).toBe(true);
    expect(postReveal.getAttribute("aria-hidden")).toBe("true");
    expect(actionBar.hidden).toBe(true);
    expect(actionBar.getAttribute("aria-hidden")).toBe("true");
    expect(actionBar.contains(nextRoundBtn)).toBe(true);
    expect(postReveal.contains(nextRoundBtn)).toBe(false);
    expect(gemBanner.getAttribute("aria-hidden")).toBe("true");
    expect(insightsCard.getAttribute("aria-hidden")).toBe("true");
    expect(leaderboardCard.getAttribute("aria-hidden")).toBe("true");
    expect(leaderboardCard.getAttribute("tabindex")).toBe("-1");
    expect(leaderboardCard.classList.contains("reveal-card-visible")).toBe(false);
    expect(nextRoundBtn.classList.contains("reveal-card")).toBe(true);
    expect(nextRoundBtn.classList.contains("reveal-card-visible")).toBe(false);
    expect(nextRoundBtn.getAttribute("aria-hidden")).toBe("true");

    // Early programmatic click while reveal is in progress is ignored
    nextRoundBtn.click();
    expect(onNextRound).not.toHaveBeenCalled();

    // After Beat 1 (120ms) and Beat 2 non-winner (600ms), post-reveal is STILL hidden
    vi.advanceTimersByTime(650);
    expect(postReveal.hidden).toBe(true);
    expect(pendingHint.hidden).toBe(false);
    nextRoundBtn.click();
    expect(onNextRound).not.toHaveBeenCalled();

    // After Beat 3 winner reveals (600ms + 340ms = 940ms), post-reveal sections, #results-action-bar & #btn-next-round unlock
    vi.advanceTimersByTime(350);
    expect(postReveal.hidden).toBe(false);
    expect(postReveal.hasAttribute("aria-hidden")).toBe(false);
    expect(actionBar.hidden).toBe(false);
    expect(actionBar.hasAttribute("aria-hidden")).toBe(false);
    expect(pendingHint.hidden).toBe(true);
    expect(skipBtn.hidden).toBe(true);
    expect(gemBanner.classList.contains("reveal-card-visible")).toBe(true);
    expect(insightsCard.classList.contains("reveal-card-visible")).toBe(true);
    expect(leaderboardCard.classList.contains("reveal-card-visible")).toBe(true);
    expect(leaderboardCard.hasAttribute("aria-hidden")).toBe(false);
    expect(nextRoundBtn.classList.contains("reveal-card-visible")).toBe(true);
    expect(nextRoundBtn.hasAttribute("aria-hidden")).toBe(false);

    nextRoundBtn.click();
    expect(onNextRound).toHaveBeenCalledTimes(1);

    resultsView.dispose();
  });

  it("reveals all cards and post-reveal sections immediately on skip click, cardsList dblclick, reduced-motion, or empty results", () => {
    // 1. Skip button click unlocks #btn-next-round and transfers focus from #btn-skip-reveal
    const onNextRound1 = vi.fn();
    const room1 = makeStandardResultsRoom();
    const view1 = createResultsScreen(room1, "host", "p1", new Map(), {
      onNextRound: onNextRound1,
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(view1.element);
    expect(root.querySelector<HTMLElement>("#post-reveal-sections")?.hidden).toBe(true);
    const skipBtn1 = root.querySelector<HTMLButtonElement>("#btn-skip-reveal")!;
    const nextBtn1 = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    skipBtn1.focus();
    skipBtn1.click();
    expect(root.querySelector<HTMLElement>("#post-reveal-sections")?.hidden).toBe(false);
    expect(root.querySelector<HTMLElement>("#reveal-pending-hint")?.hidden).toBe(true);
    expect(nextBtn1.classList.contains("reveal-card-visible")).toBe(true);
    expect(nextBtn1.hasAttribute("aria-hidden")).toBe(false);
    expect(document.activeElement).toBe(nextBtn1);
    nextBtn1.click();
    expect(onNextRound1).toHaveBeenCalledTimes(1);
    view1.dispose();

    // 2. Double-clicking cardsList
    const onNextRound2 = vi.fn();
    const room2 = makeStandardResultsRoom();
    const view2 = createResultsScreen(room2, "host", "p1", new Map(), {
      onNextRound: onNextRound2,
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(view2.element);
    expect(root.querySelector<HTMLElement>("#post-reveal-sections")?.hidden).toBe(true);
    const firstCard = root.querySelector<HTMLElement>('[data-result-player-id="p1"]')!;
    firstCard.parentElement!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(root.querySelector<HTMLElement>("#post-reveal-sections")?.hidden).toBe(false);
    expect(root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.hidden).toBe(true);
    root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
    expect(onNextRound2).toHaveBeenCalledTimes(1);
    view2.dispose();

    // 3. prefers-reduced-motion: reduce
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    try {
      const onNextRound3 = vi.fn();
      const room3 = makeStandardResultsRoom();
      const view3 = createResultsScreen(room3, "host", "p1", new Map(), {
        onNextRound: onNextRound3,
        onPlayCue: vi.fn(),
      });
      root.replaceChildren(view3.element);
      expect(root.querySelector("#btn-skip-reveal")).toBeNull();
      expect(root.querySelector<HTMLElement>("#post-reveal-sections")?.hidden).toBe(false);
      expect(root.querySelector<HTMLElement>("#reveal-pending-hint")?.hidden).toBe(true);
      const nextBtn3 = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
      expect(nextBtn3.classList.contains("reveal-card-visible")).toBe(true);
      expect(nextBtn3.hasAttribute("aria-hidden")).toBe(false);
      nextBtn3.click();
      expect(onNextRound3).toHaveBeenCalledTimes(1);
      expect(
        root
          .querySelector<HTMLElement>('[data-result-player-id="p1"]')
          ?.classList.contains("reveal-card-visible"),
      ).toBe(true);
      view3.dispose();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: originalMatchMedia,
      });
    }

    // 4. Empty results (results.length === 0) opens immediately without delay
    const onNextRound4 = vi.fn();
    const room4 = makeStandardResultsRoom();
    room4.roundResults[1] = [];
    const view4 = createResultsScreen(room4, "host", "p1", new Map(), {
      onNextRound: onNextRound4,
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(view4.element);
    expect(root.querySelector("#btn-skip-reveal")).toBeNull();
    expect(root.querySelector<HTMLElement>("#post-reveal-sections")?.hidden).toBe(false);
    expect(root.querySelector<HTMLElement>("#reveal-pending-hint")?.hidden).toBe(true);
    const nextBtn4 = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    expect(nextBtn4.classList.contains("reveal-card-visible")).toBe(true);
    nextBtn4.click();
    expect(onNextRound4).toHaveBeenCalledTimes(1);
    view4.dispose();
  });

  it("transfers keyboard focus from #btn-skip-reveal to #btn-next-round (host) or #leaderboard-card (guest) on timer completion and fallback", () => {
    vi.useFakeTimers();

    // 1. Host natural timer completion while skipBtn is focused
    const hostRoom = makeStandardResultsRoom();
    const hostView = createResultsScreen(hostRoom, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(hostView.element);
    const hostSkip = root.querySelector<HTMLButtonElement>("#btn-skip-reveal")!;
    const hostNext = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    hostSkip.focus();
    expect(document.activeElement).toBe(hostSkip);
    vi.advanceTimersByTime(1000);
    expect(hostSkip.hidden).toBe(true);
    expect(document.activeElement).toBe(hostNext);
    hostView.dispose();

    // 2. Guest skip click transfers focus to #leaderboard-card and gates waiting banner
    const guestRoom = makeStandardResultsRoom();
    const guestView = createResultsScreen(guestRoom, "player", "p2", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(guestView.element);
    const guestPostReveal = root.querySelector<HTMLElement>("#post-reveal-sections")!;
    const guestActionBar = root.querySelector<HTMLElement>("#results-action-bar")!;
    const guestDock = root.querySelector<HTMLElement>("#results-auto-advance-dock")!;
    const guestSkip = root.querySelector<HTMLButtonElement>("#btn-skip-reveal")!;
    const guestLeaderboard = root.querySelector<HTMLElement>("#leaderboard-card")!;
    expect(guestPostReveal.hidden).toBe(true);
    expect(guestActionBar.hidden).toBe(true);
    expect(guestActionBar.contains(guestDock)).toBe(true);
    expect(guestDock.textContent).toContain("ממתינים למארח");
    expect(guestDock.getAttribute("aria-hidden")).toBe("true");
    guestSkip.focus();
    guestSkip.click();
    expect(guestPostReveal.hidden).toBe(false);
    expect(guestActionBar.hidden).toBe(false);
    expect(guestActionBar.hasAttribute("aria-hidden")).toBe(false);
    expect(guestDock.hasAttribute("aria-hidden")).toBe(false);
    expect(guestDock.classList.contains("reveal-card-visible")).toBe(true);
    expect(document.activeElement).toBe(guestLeaderboard);
    guestView.dispose();

    // 3. All players failed to submit (validResults.length === 0) fallback timer unlocks & transfers focus
    const onNextRoundFallback = vi.fn();
    const fallbackRoom = makeStandardResultsRoom();
    fallbackRoom.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "נועה",
        submittedName: "",
        canonicalName: "",
        count: 0,
        status: "no_submission",
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityTier: null,
        rarityPct: 0,
        source: "local_db",
      },
    ];
    const fallbackView = createResultsScreen(fallbackRoom, "host", "p1", new Map(), {
      onNextRound: onNextRoundFallback,
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(fallbackView.element);
    const fallbackSkip = root.querySelector<HTMLButtonElement>("#btn-skip-reveal")!;
    const fallbackNext = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    fallbackNext.click();
    expect(onNextRoundFallback).not.toHaveBeenCalled();
    fallbackSkip.focus();
    vi.advanceTimersByTime(700);
    expect(root.querySelector<HTMLElement>("#post-reveal-sections")?.hidden).toBe(false);
    expect(fallbackNext.classList.contains("reveal-card-visible")).toBe(true);
    expect(document.activeElement).toBe(fallbackNext);
    fallbackNext.click();
    expect(onNextRoundFallback).toHaveBeenCalledTimes(1);
    fallbackView.dispose();
  });

  it("shows zero red rank-drop arrows after Round 1 for both host and guest clients", async () => {
    // 1. Host flow (Solo Quick Play -> Round 1 results)
    vi.useFakeTimers();
    const disposeHost = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
    root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
    vi.advanceTimersByTime(3200);
    const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
    guessInput.value = "עתליה";
    guessInput.dispatchEvent(new Event("input", { bubbles: true }));
    root
      .querySelector<HTMLButtonElement>("#btn-submit-guess")!
      .closest("form")!
      .dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    await vi.advanceTimersByTimeAsync(31_000);

    const hostLeaderboard = root.querySelector<HTMLElement>("#leaderboard-card");
    expect(hostLeaderboard).not.toBeNull();
    expect(hostLeaderboard?.querySelectorAll(".text-rose-300").length).toBe(0);
    disposeHost();

    // 2. Guest flow via applyIncomingRoomSync
    type ClientCbs = Parameters<typeof createClientTransport>[0];
    let capturedCallbacks: ClientCbs | null = null;
    vi.mocked(createClientTransport).mockImplementationOnce((cbs) => {
      capturedCallbacks = cbs;
      return {
        get status() {
          return "ready" as const;
        },
        get isLocalTab() {
          return false;
        },
        get reconnectState() {
          return { state: "idle" as const, attempt: 0, maxAttempts: 3, reason: null };
        },
        connect: vi.fn(),
        reconnect: vi.fn(() => true),
        submitGuess: vi.fn(() => Promise.resolve(true)),
        leave: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const disposeGuest = mountNamesisApp(root);
    const codeInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
    codeInput.value = "RND1X";
    nickInput.value = "יעל";
    codeInput
      .closest("form")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    const baseRoom = createRoomState("RND1X", { hostPlays: false });
    baseRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 0 });
    baseRoom.players["p2"] = makePlayer({ id: "p2", nickname: "תומר", score: 0 });

    capturedCallbacks!.onJoinAck({
      type: "JOIN_ACK",
      accepted: true,
      playerId: "p1",
      assignedNickname: "יעל",
      room: { ...baseRoom, phase: "input", round: 1, version: 1 },
    });

    const round1ResultsRoom: RoomState = {
      ...baseRoom,
      phase: "results",
      round: 1,
      version: 2,
      players: {
        p1: makePlayer({
          id: "p1",
          nickname: "יעל",
          score: 100,
          firstPlaceCount: 1,
          validRounds: 1,
        }),
        p2: makePlayer({ id: "p2", nickname: "תומר", score: 75, validRounds: 1 }),
      },
      roundResults: { 1: makeStandardResultsRoom().roundResults[1]!.slice(0, 2) },
    };
    capturedCallbacks!.onRoomSync(round1ResultsRoom, Date.now());

    const guestLeaderboard = root.querySelector<HTMLElement>("#leaderboard-card");
    expect(guestLeaderboard).not.toBeNull();
    expect(guestLeaderboard?.querySelectorAll(".text-rose-300").length).toBe(0);
    disposeGuest();
  });

  it("shows podium copy on final round with zero valid submissions and next-round copy on earlier rounds", () => {
    const baseRoom = createRoomState("ZERO1", { hostPlays: false, roundsCount: 3 });
    baseRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 0 });
    const noValidResult: RoundResult[] = [
      {
        playerId: "p1",
        nickname: "יעל",
        submittedName: "",
        canonicalName: "",
        count: 0,
        status: "no_submission",
        rank: null,
        basePoints: 0,
        rarityBonus: 0,
        points: 0,
        rarityTier: null,
        rarityPct: 0,
        source: "local_db",
      },
    ];

    // Non-final round
    baseRoom.round = 1;
    baseRoom.roundResults[1] = noValidResult;
    const round1View = createResultsScreen(baseRoom, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    expect(round1View.element.textContent).toContain("ממשיכים לסיבוב הבא");
    round1View.dispose();

    // Final round
    baseRoom.round = 3;
    baseRoom.roundResults[3] = noValidResult;
    const finalView = createResultsScreen(baseRoom, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    expect(finalView.element.textContent).toContain("עוברים לפודיום המנצחים");
    expect(finalView.element.textContent).not.toContain("ממשיכים לסיבוב הבא");
    finalView.dispose();
  });

  it("formats 3 or more duplicate players with commas and a single 'ו-' before the final player", () => {
    const room = createRoomState("DUPS3", { hostPlays: false });
    const mkDup = (id: string, nickname: string): RoundResult => ({
      playerId: id,
      nickname,
      submittedName: "דוד",
      canonicalName: "דוד",
      count: 94200,
      status: "duplicate",
      rank: null,
      basePoints: 0,
      rarityBonus: 0,
      points: 0,
      rarityTier: "mainstream",
      rarityPct: 8,
      source: "local_db",
    });
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל" });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "תומר" });
    room.players["p3"] = makePlayer({ id: "p3", nickname: "דנה" });
    room.roundResults[1] = [mkDup("p1", "יעל"), mkDup("p2", "תומר"), mkDup("p3", "דנה")];

    const view = createResultsScreen(room, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    const bannerText = view.element.querySelector("#duplicate-callout-banner")?.textContent ?? "";
    expect(bannerText).toContain("יעל, תומר ו-דנה בחרו ב״דוד״ ונפסלו!");
    view.dispose();
  });

  it("plays rare_hit and gem confetti at most once when multiple players tie for rank 1", async () => {
    vi.useFakeTimers();
    const confettiMod = await import("canvas-confetti");
    const confettiMock = vi.mocked(confettiMod.default);
    confettiMock.mockClear();

    const onPlayCue = vi.fn();
    const room = createRoomState("TIE11", { hostPlays: false });
    room.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 120 });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "תומר", score: 120 });
    room.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "יעל",
        submittedName: "אחיתופל",
        canonicalName: "אחיתופל",
        count: 9,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
        rarityPct: 92,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "תומר",
        submittedName: "זבולון",
        canonicalName: "זבולון",
        count: 9,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
        rarityPct: 92,
        source: "local_db",
      },
    ];

    const view = createResultsScreen(room, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue,
    });
    root.replaceChildren(view.element);

    await vi.advanceTimersByTimeAsync(1000);

    const rareHitCalls = onPlayCue.mock.calls.filter(([cue]) => cue === "rare_hit");
    expect(rareHitCalls.length).toBe(1);
    expect(confettiMock).toHaveBeenCalledTimes(1);
    expect(
      root.querySelector('[data-result-player-id="p1"]')?.classList.contains("winner-card-glow"),
    ).toBe(true);
    expect(
      root.querySelector('[data-result-player-id="p2"]')?.classList.contains("winner-card-glow"),
    ).toBe(true);

    view.dispose();
  });

  it("applies RTL bidi isolation, dynamic #inp-room dir, Hebrew streak badge, and directional icon mirroring", () => {
    // 1. Home screen: empty #inp-room starts dir="rtl", switches to dir="ltr" on input, restores dir="rtl" when cleared
    const disposeHome = mountNamesisApp(root);
    const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
    expect(roomInput.getAttribute("dir")).toBe("rtl");

    roomInput.value = "k7p2m";
    roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(roomInput.value).toBe("K7P2M");
    expect(roomInput.getAttribute("dir")).toBe("ltr");

    roomInput.value = "";
    roomInput.dispatchEvent(new Event("input", { bubbles: true }));
    expect(roomInput.getAttribute("dir")).toBe("rtl");

    // LogIn icon on #btn-join-room mirrors in RTL
    const joinIcon = root.querySelector("#btn-join-room svg");
    expect(joinIcon?.getAttribute("class")).toContain("rtl:scale-x-[-1]");
    disposeHome();

    // 2. Deep-link heading wraps room code in <bdi>, #inp-room starts dir="ltr", clearing restores dir="rtl"
    window.history.replaceState({}, "", "/?room=K7P2M");
    const disposeDeep = mountNamesisApp(root);
    const deepHeadingBdi = root.querySelector("h2 bdi");
    expect(deepHeadingBdi?.textContent).toBe("K7P2M");
    expect(root.querySelector<HTMLInputElement>("#inp-room")?.getAttribute("dir")).toBe("ltr");
    const clearRoomBtn = Array.from(root.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "החלף חדר",
    );
    clearRoomBtn?.click();
    expect(root.querySelector<HTMLInputElement>("#inp-room")?.getAttribute("dir")).toBe("rtl");
    disposeDeep();

    // 3. Resume banner wraps room code and nickname in <bdi>
    window.history.replaceState({}, "", "/");
    savePlayerSession({
      roomCode: "RTL99",
      playerId: "p_rtl",
      nickname: "Alex",
      savedAt: Date.now(),
    });
    const disposeResume = mountNamesisApp(root);
    const resumeBdis = Array.from(root.querySelectorAll("#resume-session-banner p bdi")).map(
      (n) => n.textContent,
    );
    expect(resumeBdis).toEqual(["RTL99", "Alex"]);
    clearPlayerSession();
    disposeResume();

    // 4. Input screen: Send and SkipForward icons mirror in RTL
    const inputRoom = createRoomState("INP11", { hostPlays: true });
    inputRoom.phase = "input";
    inputRoom.players["p1"] = makePlayer({ id: "p1", nickname: "אני", isHost: true });
    const inputView = createInputScreen(inputRoom, "host", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.replaceChildren(inputView.element);
    expect(root.querySelector("#btn-submit-guess svg")?.getAttribute("class")).toContain(
      "rtl:scale-x-[-1]",
    );
    expect(root.querySelector("#btn-finish-round-early svg")?.getAttribute("class")).toContain(
      "rtl:scale-x-[-1]",
    );

    // 5. Results screen: FastForward mirrored, streak uses × in <bdi dir="ltr"> (no Latin x), leaderboard #rank has dir="ltr"
    const resRoom = createRoomState("RES11", { hostPlays: false });
    resRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 200, streak: 3 });
    resRoom.players["p2"] = makePlayer({ id: "p2", nickname: "תומר", score: 100, streak: 1 });
    resRoom.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "יעל",
        submittedName: "עתליה",
        canonicalName: "עתליה",
        count: 885,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 0,
        points: 100,
        rarityTier: "very_rare",
        rarityPct: 41,
        source: "local_db",
      },
    ];
    const resultsView = createResultsScreen(resRoom, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(resultsView.element);
    expect(root.querySelector("#btn-skip-reveal svg")?.getAttribute("class")).toContain(
      "rtl:scale-x-[-1]",
    );
    const p1Card = root.querySelector('[data-result-player-id="p1"]')!;
    expect(p1Card.textContent).toContain("רצף ×3");
    expect(p1Card.textContent).not.toContain("רצף x3");
    const streakBdi = p1Card.querySelector("bdi");
    expect(streakBdi?.textContent).toBe("×3");
    expect(streakBdi?.getAttribute("dir")).toBe("ltr");

    const rankBadges = Array.from(root.querySelectorAll("#leaderboard-card ol li span")).filter(
      (s) => s.textContent?.startsWith("#"),
    );
    expect(rankBadges.length).toBe(2);
    for (const badge of rankBadges) {
      expect(badge.getAttribute("dir")).toBe("ltr");
    }
    resultsView.dispose();

    // 6. Podium full standings: #rank in <bdi dir="ltr"> and nickname in <bdi>
    const podRoom = createRoomState("POD44", { hostPlays: false });
    podRoom.players["p1"] = makePlayer({ id: "p1", nickname: "יעל", score: 300 });
    podRoom.players["p2"] = makePlayer({ id: "p2", nickname: "תומר", score: 200 });
    podRoom.players["p3"] = makePlayer({ id: "p3", nickname: "דנה", score: 150 });
    podRoom.players["p4"] = makePlayer({ id: "p4", nickname: "Alex", score: 50 });
    const podiumView = createPodiumScreen(podRoom, "host", "p1", "https://namesis.app/", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(podiumView.element);
    const extraRowBdis = root.querySelectorAll("ol li bdi");
    expect(extraRowBdis.length).toBe(2);
    expect(extraRowBdis[0]?.textContent).toBe("#4");
    expect(extraRowBdis[0]?.getAttribute("dir")).toBe("ltr");
    expect(extraRowBdis[1]?.textContent).toBe("Alex");

    // 7. Exit confirm modal: LogOut icon mirrors in RTL
    const exitModal = openExitConfirmModal(root, { isHost: true, onConfirm: vi.fn() });
    expect(root.querySelector("#btn-confirm-exit svg")?.getAttribute("class")).toContain(
      "rtl:scale-x-[-1]",
    );
    exitModal.close();
  });
});

describe("Scoring Error Recovery in Finalizing Phase", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    document.body.innerHTML = "";
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
    document.body.innerHTML = "";
  });

  it("renders host inline retry & skip+confirm banner and toggles back to spinner when retrying", () => {
    const room = createRoomState("ERR01", { hostPlays: true });
    room.phase = "finalizing";
    room.isFinalizingRound = false;
    room.roundRemainingMs = 0;
    room.players["host_ERR01"] = makePlayer({ id: "host_ERR01", nickname: "שחקן", isHost: true });
    room.players["b1"] = makePlayer({ id: "b1", nickname: "יעל (בוט)", isBot: true });
    room.submittedPlayerIds = ["host_ERR01", "b1"];
    room.submissions[1] = {
      host_ERR01: {
        playerId: "host_ERR01",
        rawName: "עתליה",
        normalizedName: "עתליה",
        submittedAt: 1,
      },
      b1: { playerId: "b1", rawName: "דוד", normalizedName: "דוד", submittedAt: 2 },
    };
    room.scoringError = {
      kind: "db_load_failed",
      message: "שגיאה בטעינת מאגר השמות",
      occurredAt: Date.now(),
    };

    const onRetryScoring = vi.fn();
    const onSkipRound = vi.fn();
    const view = createInputScreen(room, "host", "host_ERR01", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
      onRetryScoring,
      onSkipRound,
    });
    root.replaceChildren(view.element);

    const spinner = root.querySelector<HTMLElement>("#finalizing-banner")!;
    const errorBanner = root.querySelector<HTMLElement>("#scoring-error-banner")!;
    const retryBtn = root.querySelector<HTMLButtonElement>("#btn-retry-scoring")!;
    const skipBtn = root.querySelector<HTMLButtonElement>("#btn-skip-round")!;
    const confirmBar = root.querySelector<HTMLElement>("#skip-round-confirm-bar")!;
    const confirmSkipBtn = root.querySelector<HTMLButtonElement>("#btn-confirm-skip-round")!;
    const cancelSkipBtn = root.querySelector<HTMLButtonElement>("#btn-cancel-skip-round")!;

    expect(spinner.hidden).toBe(true);
    expect(errorBanner.hidden).toBe(false);
    expect(errorBanner.getAttribute("role")).toBeNull();
    expect(errorBanner.getAttribute("aria-live")).toBeNull();
    expect(confirmBar.getAttribute("role")).toBeNull();
    expect(confirmBar.getAttribute("aria-live")).toBeNull();
    expect(errorBanner.textContent).toContain("לא הצלחנו לחשב את תוצאות הסיבוב");
    expect(errorBanner.textContent).toContain("כל 2 הניחושים שמורים ולא אבדו");
    expect(retryBtn.textContent).toContain("נסה לחשב שוב");
    expect(skipBtn.textContent).toContain("דלג על הסיבוב (0 נק׳)");
    expect(confirmBar.hidden).toBe(true);

    const activeAnnouncer = getActiveAnnouncerElement();
    expect(activeAnnouncer).not.toBeNull();
    const assertiveText = Array.from(
      activeAnnouncer!.querySelectorAll<HTMLElement>('[data-namesis-live-region="assertive"]'),
    )
      .map((n) => n.textContent ?? "")
      .join("");
    expect(assertiveText).toContain("לא הצלחנו לחשב את תוצאות הסיבוב");

    // Locked submission card stays intact and edit button stays disabled
    expect(root.querySelector<HTMLButtonElement>("#btn-edit-guess")?.disabled).toBe(true);

    // Clicking skip opens inline confirmation and announces prompt politely; Escape cancels it
    skipBtn.focus();
    skipBtn.click();
    expect(confirmBar.hidden).toBe(false);
    expect(skipBtn.hidden).toBe(true);
    expect(onSkipRound).not.toHaveBeenCalled();
    const politeText = Array.from(
      activeAnnouncer!.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'),
    )
      .map((n) => n.textContent ?? "")
      .join("");
    expect(politeText).toContain("דילוג על הסיבוב יעביר את כולם למסך התוצאות");

    confirmBar.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(confirmBar.hidden).toBe(true);
    expect(skipBtn.hidden).toBe(false);

    // Re-open skip confirmation and confirm
    skipBtn.click();
    expect(confirmBar.hidden).toBe(false);
    cancelSkipBtn.click();
    expect(confirmBar.hidden).toBe(true);

    skipBtn.click();
    confirmSkipBtn.click();
    expect(onSkipRound).toHaveBeenCalledTimes(1);

    // Clicking retry invokes callback and patching room with cleared scoringError restores spinner
    retryBtn.click();
    expect(onRetryScoring).toHaveBeenCalledTimes(1);

    room.scoringError = null;
    room.isFinalizingRound = true;
    view.patchRoom(room);
    expect(errorBanner.hidden).toBe(true);
    expect(spinner.hidden).toBe(false);

    view.dispose();
  });

  it("renders calm waiting banner for guests with no host recovery buttons", () => {
    const room = createRoomState("ERR02", { hostPlays: false });
    room.phase = "finalizing";
    room.isFinalizingRound = false;
    room.roundRemainingMs = 0;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "נועה" });
    room.players["p2"] = makePlayer({ id: "p2", nickname: "איתמר" });
    room.submittedPlayerIds = ["p1", "p2"];
    room.submissions[1] = {
      p1: { playerId: "p1", rawName: "עתליה", normalizedName: "עתליה", submittedAt: 1 },
    };
    room.scoringError = {
      kind: "scoring_failed",
      message: "שגיאה בחישוב תוצאות הסיבוב",
      occurredAt: Date.now(),
    };

    const view = createInputScreen(room, "player", "p1", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.replaceChildren(view.element);

    const spinner = root.querySelector<HTMLElement>("#finalizing-banner")!;
    const errorBanner = root.querySelector<HTMLElement>("#scoring-error-banner")!;

    expect(spinner.hidden).toBe(true);
    expect(errorBanner.hidden).toBe(false);
    expect(errorBanner.getAttribute("role")).toBeNull();
    expect(errorBanner.getAttribute("aria-live")).toBeNull();
    expect(errorBanner.textContent).toContain(
      "שגיאה בחישוב התוצאות. המארח מנסה שוב, והניחושים שלכם שמורים.",
    );
    const guestAnnouncer = getActiveAnnouncerElement();
    expect(guestAnnouncer).not.toBeNull();
    const guestPoliteText = Array.from(
      guestAnnouncer!.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'),
    )
      .map((n) => n.textContent ?? "")
      .join("");
    expect(guestPoliteText).toContain(
      "שגיאה בחישוב התוצאות. המארח מנסה שוב, והניחושים שלכם שמורים.",
    );
    expect(root.querySelector("#btn-retry-scoring")).toBeNull();
    expect(root.querySelector("#btn-skip-round")).toBeNull();
    // Guest's own locked submission remains visible and non-editable
    expect(root.textContent).toContain("עתליה");
    expect(root.querySelector<HTMLButtonElement>("#btn-edit-guess")?.disabled).toBe(true);

    view.dispose();
  });

  it("renders explicit skipped-round notice on Results screen instead of 'nobody scored'", () => {
    const room = createRoomState("SKP01", { hostPlays: true, roundsCount: 5 });
    room.phase = "results";
    room.round = 1;
    room.players["p1"] = makePlayer({ id: "p1", nickname: "דני", isHost: true, score: 120 });
    room.roundResults[1] = [];
    room.skippedRounds = [1];

    const view = createResultsScreen(room, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(view.element);

    const notice = root.querySelector<HTMLElement>("#skipped-round-notice");
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain("הסיבוב דולג על ידי המארח (0 נק׳)");
    expect(root.textContent).not.toContain("אף אחד לא קלע");
    view.dispose();
  });

  it("holds room in finalizing when loadNameDatabaseForCountry rejects, then scores preserved guesses on retry", async () => {
    const getLoadedMock = vi.mocked(getLoadedNamesDb);
    const loadDbMock = vi.mocked(loadNameDatabaseForCountry);
    const origGetLoaded = getLoadedMock.getMockImplementation();
    const origLoadDb = loadDbMock.getMockImplementation();
    const actualDb = createNameDatabase(NAMES_DB, { preNormalized: true });

    // Force ensureHostDb() to call loadNameDatabaseForCountry() and fail on first attempts
    getLoadedMock.mockReturnValue(null);
    let failDb = true;
    loadDbMock.mockImplementation(async () => {
      if (failDb) {
        throw new Error("Network offline");
      }
      return actualDb;
    });

    const dispose = mountNamesisApp(root);
    try {
      // Start solo game (host + bots), submit a real guess, then finish round
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
      vi.advanceTimersByTime(3100);

      const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
      guessInput.value = "עתליה";
      guessInput.dispatchEvent(new Event("input", { bubbles: true }));
      guessInput.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await vi.advanceTimersByTimeAsync(100);

      // Let the solo round timer expire while DB load rejects
      await vi.advanceTimersByTimeAsync(31_000);

      // Room must stay on InputView in finalizing with scoring-error banner (NOT results!)
      expect(root.querySelector("#btn-next-round")).toBeNull();
      const errorBanner = root.querySelector<HTMLElement>("#scoring-error-banner")!;
      expect(errorBanner.hidden).toBe(false);
      expect(errorBanner.textContent).toContain("שגיאה בטעינת מאגר השמות");

      // Connectivity returns -> click retry -> transitions to real results with preserved guess scored
      failDb = false;
      root.querySelector<HTMLButtonElement>("#btn-retry-scoring")!.click();
      await vi.advanceTimersByTimeAsync(100);

      expect(root.querySelector("#btn-next-round")).not.toBeNull();
      expect(root.textContent).toContain("עתליה");
      expect(root.textContent).not.toContain("אף אחד לא קלע");
    } finally {
      dispose();
      if (origGetLoaded) getLoadedMock.mockImplementation(origGetLoaded);
      if (origLoadDb) loadDbMock.mockImplementation(origLoadDb);
    }
  });

  it("shows inline retry banner when scoreRound throws and supports both retry and confirmed skip", async () => {
    const scoreRoundMock = vi.mocked(scoreRound);
    const originalImpl = scoreRoundMock.getMockImplementation();

    // Case 1: scoreRound throws once, then succeeds on retry
    let shouldThrow = true;
    scoreRoundMock.mockImplementation(async (...args) => {
      if (shouldThrow) {
        throw new Error("Scoring boom");
      }
      return originalImpl ? originalImpl(...args) : [];
    });

    const dispose = mountNamesisApp(root);
    try {
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
      vi.advanceTimersByTime(3100);

      const guessInput = root.querySelector<HTMLInputElement>("#inp-guess")!;
      guessInput.value = "עתליה";
      guessInput.dispatchEvent(new Event("input", { bubbles: true }));
      guessInput.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await vi.advanceTimersByTimeAsync(31_000);

      const errorBanner = root.querySelector<HTMLElement>("#scoring-error-banner")!;
      expect(errorBanner.hidden).toBe(false);
      expect(errorBanner.textContent).toContain("שגיאה בחישוב תוצאות הסיבוב");
      expect(root.querySelector("#btn-next-round")).toBeNull();

      // Retry succeeds -> transitions to results
      shouldThrow = false;
      root.querySelector<HTMLButtonElement>("#btn-retry-scoring")!.click();
      await vi.advanceTimersByTimeAsync(100);
      expect(root.querySelector("#btn-next-round")).not.toBeNull();
      expect(root.textContent).toContain("עתליה");

      // Complete reveal animation so #btn-next-round is unlocked
      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();

      // Case 2: Next round fails persistently on timer expiry -> host skips with confirmation
      shouldThrow = true;
      root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
      await vi.advanceTimersByTimeAsync(3100);
      await vi.advanceTimersByTimeAsync(31_000);

      expect(root.querySelector<HTMLElement>("#scoring-error-banner")?.hidden).toBe(false);
      root.querySelector<HTMLButtonElement>("#btn-skip-round")!.click();
      root.querySelector<HTMLButtonElement>("#btn-confirm-skip-round")!.click();
      await vi.advanceTimersByTimeAsync(50);

      // Advances cleanly to results with explicit skipped-round notice
      expect(root.querySelector("#skipped-round-notice")).not.toBeNull();
      expect(root.querySelector("#btn-next-round")).not.toBeNull();
      expect(root.textContent).not.toContain("אף אחד לא קלע");
    } finally {
      dispose();
      if (originalImpl) scoreRoundMock.mockImplementation(originalImpl);
    }
  });

  it("safely re-enters finalizeRound when resuming a host session saved in finalizing", async () => {
    const savedRoom = createRoomState("RES99", { hostPlays: true });
    savedRoom.phase = "finalizing";
    savedRoom.isFinalizingRound = false;
    savedRoom.round = 1;
    savedRoom.scoringError = {
      kind: "db_load_failed",
      message: "שגיאה בטעינת מאגר השמות",
      occurredAt: Date.now(),
    };
    savedRoom.players["host_RES99"] = makePlayer({
      id: "host_RES99",
      nickname: "דני",
      isHost: true,
    });
    savedRoom.players["bot_1"] = makePlayer({
      id: "bot_1",
      nickname: "יעל (בוט)",
      isBot: true,
    });
    savedRoom.submittedPlayerIds = ["host_RES99", "bot_1"];
    savedRoom.submissions[1] = {
      host_RES99: {
        playerId: "host_RES99",
        rawName: "עתליה",
        normalizedName: "עתליה",
        submittedAt: 10,
      },
      bot_1: {
        playerId: "bot_1",
        rawName: "דוד",
        normalizedName: "דוד",
        submittedAt: 20,
      },
    };
    saveHostSession({
      roomCode: "RES99",
      relayHostToken: "tok_res99",
      hostNickname: "דני",
      localPlayerId: "host_RES99",
      room: savedRoom,
      savedAt: Date.now(),
    });

    const dispose = mountNamesisApp(root);
    root.querySelector<HTMLButtonElement>("#btn-resume-host-session")!.click();
    await vi.advanceTimersByTimeAsync(100);

    // Re-entered finalizeRound, scored preserved submissions, and transitioned to results
    expect(root.querySelector("#btn-next-round")).not.toBeNull();
    expect(root.textContent).toContain("עתליה");
    expect(root.textContent).toContain("דוד");

    dispose();
  });
});

describe("Per-country calibration UI integration (IL & US)", () => {
  it("podium triggers hasBigBlunder at 5,000 for IL and at 50,000 for US", () => {
    const makeCalibratedPodiumRoom = (country: "IL" | "US", mostCommonCount: number): RoomState => {
      const room = createRoomState("CAL01", { country });
      room.phase = "podium";
      room.players = {
        p1: makePlayer({ id: "p1", nickname: "Alex", score: 200 }),
        p2: makePlayer({ id: "p2", nickname: "Sam", score: 150 }),
      };
      room.mostCommonOverall = {
        name: "Noah",
        count: mostCommonCount,
        playerId: "p2",
        nickname: "Sam",
        round: 1,
      };
      room.totalDuplicateCollisions = 2;
      return room;
    };

    const noopCallbacks = {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
    };

    // IL at 5,000 -> triggers big blunder
    const ilAt5k = createPodiumScreen(
      makeCalibratedPodiumRoom("IL", 5_000),
      "host",
      null,
      "https://namesis.app/",
      noopCallbacks,
    );
    expect(ilAt5k.element.textContent).toContain("השם הכי נפוץ");
    expect(ilAt5k.element.textContent).not.toContain("טלפתיה במשחק");

    // US at 5,000 (and 49,999) -> below US threshold (50,000), falls back to duplicate telepathy
    const usAt5k = createPodiumScreen(
      makeCalibratedPodiumRoom("US", 5_000),
      "host",
      null,
      "https://namesis.app/",
      noopCallbacks,
    );
    expect(usAt5k.element.textContent).toContain("טלפתיה במשחק");
    expect(usAt5k.element.textContent).not.toContain("השם הכי נפוץ");

    const usAt49999 = createPodiumScreen(
      makeCalibratedPodiumRoom("US", 49_999),
      "host",
      null,
      "https://namesis.app/",
      noopCallbacks,
    );
    expect(usAt49999.element.textContent).toContain("טלפתיה במשחק");

    // US at 50,000 -> triggers big blunder
    const usAt50k = createPodiumScreen(
      makeCalibratedPodiumRoom("US", 50_000),
      "host",
      null,
      "https://namesis.app/",
      noopCallbacks,
    );
    expect(usAt50k.element.textContent).toContain("השם הכי נפוץ");
    expect(usAt50k.element.textContent).not.toContain("טלפתיה במשחק");
  });

  it("displays calibration.ultraRareThreshold in results banner and How-To-Play modal", () => {
    const usRoom = createRoomState("USRES", { country: "US" });
    usRoom.phase = "results";
    usRoom.round = 1;
    usRoom.players = {
      p1: makePlayer({ id: "p1", nickname: "Alex", score: 120 }),
    };
    usRoom.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "Alex",
        submittedName: "Zephyr",
        canonicalName: "Zephyr",
        count: 40,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
        rarityPct: 76,
        source: "local_db",
      },
    ];

    const resultsView = createResultsScreen(usRoom, "host", null, new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    const gemBanner = resultsView.element.querySelector("#gem-bonus-banner");
    expect(gemBanner?.textContent).toContain("פחות מ-50");
    resultsView.dispose();

    const modalRoot = document.createElement("div");
    document.body.appendChild(modalRoot);
    const ilModal = openHowToPlayModal(modalRoot);
    expect(ilModal.element.textContent).toContain("פחות מ-15");
    ilModal.close();

    const usModal = openHowToPlayModal(modalRoot, undefined, "US");
    expect(usModal.element.textContent).toContain("פחות מ-50");
    usModal.close();

    const caModal = openHowToPlayModal(modalRoot, undefined, "CA");
    expect(caModal.element.textContent).toContain("פחות מ-35");
    caModal.close();

    const ieModal = openHowToPlayModal(modalRoot, undefined, "IE");
    expect(ieModal.element.textContent).toContain("פחות מ-20");
    ieModal.close();

    for (const [country, count, expectedText] of [
      ["CA", 30, "פחות מ-35"],
      ["IE", 18, "פחות מ-20"],
    ] as const) {
      const countryRoom = createRoomState(`${country}RES`, { country });
      countryRoom.phase = "results";
      countryRoom.round = 1;
      countryRoom.players = {
        p1: makePlayer({ id: "p1", nickname: "Alex", score: 120 }),
      };
      countryRoom.roundResults[1] = [
        {
          playerId: "p1",
          nickname: "Alex",
          submittedName: "Aabir",
          canonicalName: "Aabir",
          count,
          status: "valid",
          rank: 1,
          basePoints: 100,
          rarityBonus: 20,
          points: 120,
          rarityTier: "legendary",
          rarityPct: 76,
          source: "local_db",
        },
      ];
      const countryResults = createResultsScreen(countryRoom, "host", null, new Map(), {
        onNextRound: vi.fn(),
        onPlayCue: vi.fn(),
      });
      expect(countryResults.element.querySelector("#gem-bonus-banner")?.textContent).toContain(
        expectedText,
      );
      countryResults.dispose();
    }

    modalRoot.remove();
  });

  it("strips English (Bot) suffix in US solo lobby chips and Hebrew (בוט) suffix in IL", () => {
    const lobbyCallbacks = {
      onUpdateSettings: vi.fn(),
      onToggleHostPlays: vi.fn(),
      onHostNicknameChange: vi.fn(),
      onAddBot: vi.fn(),
      onKickPlayer: vi.fn(),
      onStartGame: vi.fn(),
      onNotify: vi.fn(),
    };

    const usRoom = createRoomState("USLOB", { country: "US", hostPlays: true });
    usRoom.players = {
      host_1: makePlayer({ id: "host_1", nickname: "Host", isHost: true }),
      bot_1: makePlayer({ id: "bot_1", nickname: "Maya (Bot)", isBot: true }),
    };

    const usLobby = createLobbyScreen(
      usRoom,
      "host",
      "host_1",
      "offline",
      "https://namesis.app/",
      "Host",
      lobbyCallbacks,
      { soloMode: true },
    );
    const usChipsText = usLobby.element.querySelector("#player-list")?.textContent ?? "";
    expect(usChipsText).toContain("Maya");
    expect(usChipsText).not.toContain("(Bot)");

    const ilRoom = createRoomState("ILLOB", { country: "IL", hostPlays: true });
    ilRoom.players = {
      host_1: makePlayer({ id: "host_1", nickname: "מארח", isHost: true }),
      bot_1: makePlayer({ id: "bot_1", nickname: "יעל (בוט)", isBot: true }),
    };

    const ilLobby = createLobbyScreen(
      ilRoom,
      "host",
      "host_1",
      "offline",
      "https://namesis.app/",
      "מארח",
      lobbyCallbacks,
      { soloMode: true },
    );
    const ilChipsText = ilLobby.element.querySelector("#player-list")?.textContent ?? "";
    expect(ilChipsText).toContain("יעל");
    expect(ilChipsText).not.toContain("(בוט)");
  });
});
