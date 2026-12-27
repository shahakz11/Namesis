import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState, getDailyDateKey, getDailyPuzzleNumber } from "@/engine";
import { clearDailyChallengeState, recordDailyChallengeResult } from "@/network";
import { mountNamesisApp } from "./app";
import { createHomeScreen } from "./screens/home";
import { createPodiumScreen } from "./screens/podium";
import "./screens/roomScreens";

vi.mock("canvas-confetti", () => ({ default: vi.fn() }));

describe("Daily Challenge UI", () => {
  let root: HTMLElement;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    clearDailyChallengeState();
    root.remove();
    vi.restoreAllMocks();
  });

  it("renders the Home Daily Challenge card in unplayed state while preserving Solo Quick Play", () => {
    const onStartDailyChallenge = vi.fn();
    const onSoloQuickPlay = vi.fn();

    const home = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
        dailyChallenge: {
          dateKey: "2026-02-11",
          puzzleNumber: 42,
          currentStreak: 4,
          bestStreak: 7,
          todayResult: null,
        },
      },
      {
        onSoloQuickPlay,
        onStartDailyChallenge,
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
      },
    );

    const dailyCard = home.element.querySelector("#home-daily-card");
    expect(dailyCard).not.toBeNull();
    expect(dailyCard?.textContent).toContain("אתגר יומי");
    expect(dailyCard?.textContent).toContain("#42");
    expect(dailyCard?.querySelector("#home-daily-streak-pill")?.textContent).toContain(
      "רצף 4 ימים",
    );

    const dailyBtn = home.element.querySelector<HTMLButtonElement>("#btn-daily-challenge");
    expect(dailyBtn?.dataset["dailyState"]).toBe("unplayed");
    dailyBtn?.click();
    expect(onStartDailyChallenge).toHaveBeenCalledTimes(1);

    const soloBtn = home.element.querySelector<HTMLButtonElement>("#btn-solo-quick-play");
    expect(soloBtn).not.toBeNull();
    soloBtn?.click();
    expect(onSoloQuickPlay).toHaveBeenCalledTimes(1);

    home.dispose?.();
  });

  it("renders the Home Daily Challenge card in completed state with score, grid, countdown, and summary action", () => {
    const onStartDailyChallenge = vi.fn();
    const onViewDailySummary = vi.fn();

    const home = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
        dailyChallenge: {
          dateKey: "2026-02-11",
          puzzleNumber: 42,
          currentStreak: 5,
          bestStreak: 5,
          todayResult: {
            dateKey: "2026-02-11",
            puzzleNumber: 42,
            score: 430,
            rank: 1,
            rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"],
            completedAt: Date.now(),
          },
        },
      },
      {
        onSoloQuickPlay: vi.fn(),
        onStartDailyChallenge,
        onViewDailySummary,
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
      },
    );

    expect(home.element.querySelector("#home-daily-completed-badge")?.textContent).toContain(
      "הושלם",
    );
    expect(home.element.querySelector("#home-daily-grid-preview")?.textContent).toBe("🟪🟨🟩🟦⬜");
    expect(home.element.querySelector("#home-daily-score")?.textContent).toContain("430");
    expect(home.element.querySelector("#home-daily-countdown")?.textContent).toMatch(
      /^\d{2}:\d{2}:\d{2}$/,
    );

    const dailyBtn = home.element.querySelector<HTMLButtonElement>("#btn-daily-challenge");
    expect(dailyBtn?.dataset["dailyState"]).toBe("completed");
    dailyBtn?.click();
    expect(onViewDailySummary).toHaveBeenCalledTimes(1);
    expect(onStartDailyChallenge).not.toHaveBeenCalled();

    home.dispose?.();
  });

  it("opens the spoiler-free Daily Summary modal when clicking a completed daily card in the mounted app", () => {
    const todayKey = getDailyDateKey();
    const puzzleNum = getDailyPuzzleNumber(todayKey);
    recordDailyChallengeResult({
      dateKey: todayKey,
      puzzleNumber: puzzleNum,
      score: 460,
      rank: 1,
      rounds: ["legendary", "legendary", "very_rare", "rare", "familiar"],
    });

    const dispose = mountNamesisApp(root);

    const dailyBtn = root.querySelector<HTMLButtonElement>("#btn-daily-challenge");
    expect(dailyBtn?.dataset["dailyState"]).toBe("completed");
    dailyBtn?.click();

    const modal = root.querySelector("#daily-summary-modal");
    expect(modal).not.toBeNull();
    expect(modal?.textContent).toContain(`#${puzzleNum}`);
    expect(modal?.querySelector("#daily-modal-rarity-grid")?.textContent).toBe("🟪🟪🟨🟩🟦");
    expect(modal?.textContent).toContain("460");
    // Did not start a duplicate game
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();

    dispose();
  });

  it("renders the Daily Challenge podium card and copies spoiler-free share text", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    Object.defineProperty(navigator, "share", {
      value: undefined,
      configurable: true,
    });

    const room = createRoomState("DAILY", { roundsCount: 5 });
    room.phase = "podium";
    room.players["p1"] = {
      id: "p1",
      nickname: "שחקן",
      score: 440,
      isBot: false,
      isHost: true,
      connected: true,
      joinedMidRound: false,
      streak: 3,
      validRounds: 5,
      firstPlaceCount: 3,
      bestRarityCount: 11,
    };
    room.rarestOverall = {
      name: "אחיתופל",
      count: 11,
      playerId: "p1",
      nickname: "שחקן",
      round: 1,
    };

    const onNotify = vi.fn();
    const podium = createPodiumScreen(
      room,
      "host",
      "p1",
      "https://namesis.app/",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify,
        onPlayCue: vi.fn(),
      },
      {
        soloMode: true,
        dailyChallenge: {
          dateKey: "2026-02-11",
          puzzleNumber: 42,
          score: 440,
          streak: 3,
          bestStreak: 5,
          rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"],
        },
      },
    );

    expect(podium.element.querySelector("#podium-daily-summary-card")).not.toBeNull();
    expect(podium.element.querySelector("#podium-daily-rarity-grid")?.textContent).toBe(
      "🟪🟨🟩🟦⬜",
    );
    expect(podium.element.querySelector("#btn-play-again")?.textContent?.trim()).toBe(
      "משחק סולו חופשי",
    );

    podium.element.querySelector<HTMLButtonElement>("#btn-daily-podium-share")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(copied).toContain("Namesis #42");
    expect(copied).toContain("🟪🟨🟩🟦⬜");
    expect(copied).toContain("440 נק׳");
    expect(copied).toContain("רצף 3 ימים");
    expect(copied).not.toContain("אחיתופל");

    podium.dispose?.();
  });
});
