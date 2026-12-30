import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRoomState,
  DAILY_ARCHIVE_WINDOW_DAYS,
  DAILY_LAUNCH_DATE_KEY,
  generateDailyConstraints,
  getDailyDateKey,
  getDailyPuzzleNumber,
  getPreviousDateKey,
} from "@/engine";
import { resetI18nForTests, setLocale } from "@/i18n";
import {
  clearDailyChallengeState,
  extractDailyChallengeFromUrl,
  loadDailyChallengeState,
  recordDailyChallengeResult,
  savePlayerProfile,
} from "@/network";
import { mountNamesisApp } from "./app";
import { createDailyRarityGrid } from "./components/dailyRarityGrid";
import { openDailyHubModal, openDailySummaryModal } from "./modals";
import { createHomeScreen } from "./screens/home";
import { createPodiumScreen } from "./screens/podium";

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
    resetI18nForTests();
    clearDailyChallengeState("IL");
    clearDailyChallengeState("US");
    localStorage.clear();
    window.history.replaceState(null, "", "/");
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
    const homeGrid = home.element.querySelector("#home-daily-grid-preview");
    expect(homeGrid?.textContent).toBe("🟪🟨🟩🟦⬜");
    expect(homeGrid?.tagName).toBe("SPAN");
    expect(homeGrid?.getAttribute("role")).toBe("img");
    expect(homeGrid?.getAttribute("dir")).toBe("ltr");
    expect(homeGrid?.getAttribute("aria-label")).toBe(
      "טבלת נדירות: סיבוב 1 אגדי, סיבוב 2 נדיר מאוד, סיבוב 3 נדיר, סיבוב 4 מוכר, סיבוב 5 נפוץ",
    );
    const homeGridEmojiSpan = homeGrid?.querySelector('span[aria-hidden="true"]');
    expect(homeGridEmojiSpan?.textContent).toBe("🟪🟨🟩🟦⬜");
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
    const modalGrid = modal?.querySelector("#daily-modal-rarity-grid");
    expect(modalGrid?.textContent).toBe("🟪🟪🟨🟩🟦");
    expect(modalGrid?.tagName).toBe("DIV");
    expect(modalGrid?.getAttribute("role")).toBe("img");
    expect(modalGrid?.getAttribute("dir")).toBe("ltr");
    expect(modalGrid?.getAttribute("aria-label")).toBe(
      "טבלת נדירות: סיבוב 1 אגדי, סיבוב 2 אגדי, סיבוב 3 נדיר מאוד, סיבוב 4 נדיר, סיבוב 5 מוכר",
    );
    expect(modalGrid?.querySelector('span[aria-hidden="true"]')?.textContent).toBe("🟪🟪🟨🟩🟦");
    expect(modal?.textContent).toContain("460");
    const modalBullets = Array.from(modal?.querySelectorAll("span") ?? []).filter(
      (span) => span.textContent === "•",
    );
    expect(modalBullets).toHaveLength(1);
    for (const bullet of modalBullets) {
      expect(bullet.getAttribute("aria-hidden")).toBe("true");
    }
    // Did not start a duplicate game
    expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();

    dispose();
  });

  it("marks both bullet separators in Daily Summary modal as aria-hidden when bestStreak > 1", () => {
    const handle = openDailySummaryModal(root, {
      result: {
        dateKey: "2026-02-11",
        puzzleNumber: 42,
        score: 460,
        rank: 1,
        rounds: ["legendary", "legendary", "very_rare", "rare", "familiar"],
        completedAt: Date.now(),
      },
      currentStreak: 3,
      bestStreak: 5,
      shareUrl: "https://namesis.app/",
      onNotify: vi.fn(),
    });

    const modal = root.querySelector("#daily-summary-modal");
    expect(modal).not.toBeNull();
    const modalBullets = Array.from(modal?.querySelectorAll("span") ?? []).filter(
      (span) => span.textContent === "•",
    );
    expect(modalBullets).toHaveLength(2);
    for (const bullet of modalBullets) {
      expect(bullet.getAttribute("aria-hidden")).toBe("true");
    }

    handle.close();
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

    const podiumCard = podium.element.querySelector("#podium-daily-summary-card");
    expect(podiumCard).not.toBeNull();
    const podiumBullets = Array.from(podiumCard?.querySelectorAll("span") ?? []).filter(
      (span) => span.textContent === "•",
    );
    expect(podiumBullets).toHaveLength(0);
    // Single Share CTA in Daily Challenge mode (no duplicate #btn-share-summary)
    expect(podium.element.querySelector("#btn-daily-podium-share")).not.toBeNull();
    expect(podium.element.querySelector("#btn-share-summary")).toBeNull();
    const podiumGrid = podium.element.querySelector("#podium-daily-rarity-grid");
    expect(podiumGrid?.textContent).toBe("🟪🟨🟩🟦⬜");
    expect(podiumGrid?.tagName).toBe("DIV");
    expect(podiumGrid?.getAttribute("role")).toBe("img");
    expect(podiumGrid?.getAttribute("dir")).toBe("ltr");
    expect(podiumGrid?.getAttribute("aria-label")).toBe(
      "טבלת נדירות ללא ספוילרים: סיבוב 1 אגדי, סיבוב 2 נדיר מאוד, סיבוב 3 נדיר, סיבוב 4 מוכר, סיבוב 5 נפוץ",
    );
    expect(podiumGrid?.querySelector('span[aria-hidden="true"]')?.textContent).toBe("🟪🟨🟩🟦⬜");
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
    expect(copied).toContain("https://namesis.app/?daily=2026-02-11&c=IL&target=440");

    podium.dispose?.();
  });

  it("includes custom challenger nickname in Daily podium share link and renders win/tie/loss head-to-head comparison", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    Object.defineProperty(navigator, "share", {
      value: undefined,
      configurable: true,
    });

    const room = createRoomState("DAILY", { roundsCount: 5, country: "US" });
    room.phase = "podium";
    room.players["p1"] = {
      id: "p1",
      nickname: "Noa",
      score: 480,
      isBot: false,
      isHost: true,
      connected: true,
      joinedMidRound: false,
      streak: 2,
      validRounds: 5,
      firstPlaceCount: 4,
      bestRarityCount: 18,
    };

    const makePodium = (score: number, targetScore: number) =>
      createPodiumScreen(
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
          dailyChallenge: {
            dateKey: "2026-03-15",
            puzzleNumber: 74,
            score,
            streak: 2,
            bestStreak: 4,
            rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"],
            challenger: {
              dateKey: "2026-03-15",
              country: "US",
              targetScore,
              challengerName: "Maya",
            },
          },
        },
      );

    // Win case (+60)
    const winPodium = makePodium(480, 420);
    const winCard = winPodium.element.querySelector<HTMLElement>(
      "#podium-daily-challenge-comparison",
    );
    expect(winCard?.dataset["challengeOutcome"]).toBe("win");
    expect(winCard?.dataset["challengeDelta"]).toBe("60");
    expect(winCard?.textContent).toContain("Maya");
    expect(winCard?.textContent).toContain("+60");

    winPodium.element.querySelector<HTMLButtonElement>("#btn-daily-podium-share")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const copied = String(writeText.mock.calls[0]?.[0] ?? "");
    const sharedUrl = copied.trim().split("\n").pop() ?? "";
    expect(extractDailyChallengeFromUrl(sharedUrl)).toEqual({
      dateKey: "2026-03-15",
      country: "US",
      targetScore: 480,
      challengerName: "Noa",
    });
    winPodium.dispose?.();

    // Tie case (0)
    const tiePodium = makePodium(420, 420);
    const tieCard = tiePodium.element.querySelector<HTMLElement>(
      "#podium-daily-challenge-comparison",
    );
    expect(tieCard?.dataset["challengeOutcome"]).toBe("tie");
    expect(tieCard?.dataset["challengeDelta"]).toBe("0");
    tiePodium.dispose?.();

    // Loss case (-45)
    const lossPodium = makePodium(375, 420);
    const lossCard = lossPodium.element.querySelector<HTMLElement>(
      "#podium-daily-challenge-comparison",
    );
    expect(lossCard?.dataset["challengeOutcome"]).toBe("loss");
    expect(lossCard?.dataset["challengeDelta"]).toBe("-45");
    expect(lossCard?.textContent).toContain("45");
    lossPodium.dispose?.();
  });

  it("loads ?daily= deep link on startup, switches country, renders invitation banner, and dismisses cleanly", () => {
    window.history.replaceState(null, "", "/?daily=2026-03-15&c=US&target=4250&by=Noa");
    const dispose = mountNamesisApp(root);

    // Selected US country
    const usBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-US");
    expect(usBtn?.getAttribute("aria-pressed")).toBe("true");

    // Invitation banner rendered in place of standard daily card
    const banner = root.querySelector<HTMLElement>("#home-daily-challenge-banner");
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain(`#${getDailyPuzzleNumber("2026-03-15")}`);
    expect(banner?.textContent).toContain("Noa");
    expect(banner?.textContent).toContain("4,250");
    expect(root.querySelector("#home-daily-card")).toBeNull();

    // Dismissing banner clears pending state and strips query params via replaceState
    root.querySelector<HTMLButtonElement>("#btn-dismiss-daily-challenge")?.click();
    expect(root.querySelector("#home-daily-challenge-banner")).toBeNull();
    expect(root.querySelector("#home-daily-card")).not.toBeNull();
    expect(window.location.search).toBe("");

    dispose();
  });

  it("prioritizes ?room= over ?daily= when both appear and fails silently on malformed ?daily= params", () => {
    window.history.replaceState(null, "", "/?room=K7P2M&daily=2026-03-15&c=US&target=4250&by=Noa");
    const disposeRoom = mountNamesisApp(root);
    expect(root.querySelector("#home-daily-challenge-banner")).toBeNull();
    expect(root.querySelector<HTMLInputElement>("#inp-room")?.value).toBe("K7P2M");
    disposeRoom();

    window.history.replaceState(null, "", "/?daily=2026-02-30&c=XX&target=-9&by=%3Cscript%3E");
    const disposeBad = mountNamesisApp(root);
    expect(root.querySelector("#home-daily-challenge-banner")).toBeNull();
    expect(root.querySelector("#home-daily-card")).not.toBeNull();
    expect(
      root.querySelector<HTMLButtonElement>("#btn-home-country-IL")?.getAttribute("aria-pressed"),
    ).toBe("true");
    disposeBad();
  });

  it("starts the exact 5-round Daily Challenge sequence when tapping the invitation banner CTA", () => {
    const dateKey = "2026-03-15";
    const expectedConstraints = generateDailyConstraints(dateKey, "IL");
    expect(expectedConstraints).toHaveLength(5);

    window.history.replaceState(
      null,
      "",
      `/?daily=${dateKey}&c=IL&target=420&by=${encodeURIComponent("נועה")}`,
    );
    const dispose = mountNamesisApp(root);

    const acceptBtn = root.querySelector<HTMLButtonElement>("#btn-accept-daily-challenge");
    expect(acceptBtn).not.toBeNull();
    acceptBtn?.click();

    // Query params cleared and game session started (left Home screen)
    expect(window.location.search).toBe("");
    expect(root.querySelector("#home-daily-challenge-banner")).toBeNull();
    expect(root.querySelector("#btn-solo-quick-play")).toBeNull();

    dispose();
  });

  it("auto-opens Daily Summary modal with head-to-head comparison when opening a ?daily= link already completed", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    Object.defineProperty(navigator, "share", {
      value: undefined,
      configurable: true,
    });

    const todayKey = getDailyDateKey(undefined, "IL");
    const puzzleNum = getDailyPuzzleNumber(todayKey);
    savePlayerProfile({ nickname: "יעל" });
    recordDailyChallengeResult(
      {
        dateKey: todayKey,
        puzzleNumber: puzzleNum,
        score: 490,
        rank: 1,
        rounds: ["legendary", "legendary", "very_rare", "rare", "familiar"],
      },
      undefined,
      "IL",
    );

    window.history.replaceState(
      null,
      "",
      `/?daily=${todayKey}&c=IL&target=420&by=${encodeURIComponent("נועה")}`,
    );
    const dispose = mountNamesisApp(root);

    const modal = root.querySelector("#daily-summary-modal");
    expect(modal).not.toBeNull();
    const comparison = modal?.querySelector<HTMLElement>("#daily-modal-challenge-comparison");
    expect(comparison).not.toBeNull();
    expect(comparison?.dataset["challengeOutcome"]).toBe("win");
    expect(comparison?.dataset["challengeDelta"]).toBe("70");
    expect(comparison?.textContent).toContain("נועה");

    // Sharing from the Daily Summary modal includes the validated deep-link URL
    modal?.querySelector<HTMLButtonElement>("#btn-daily-modal-share")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = String(writeText.mock.calls[0]?.[0] ?? "");
    const sharedUrl = copied.trim().split("\n").pop() ?? "";
    expect(extractDailyChallengeFromUrl(sharedUrl)).toEqual({
      dateKey: todayKey,
      country: "IL",
      targetScore: 490,
      challengerName: "יעל",
    });

    dispose();
  });

  it("renders challenger comparison directly inside openDailySummaryModal", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = openDailySummaryModal(container, {
      result: {
        dateKey: "2026-03-15",
        puzzleNumber: 74,
        score: 380,
        rank: 2,
        rounds: ["very_rare", "rare", "rare", "familiar", "mainstream"],
        completedAt: Date.now(),
      },
      currentStreak: 2,
      bestStreak: 4,
      shareUrl: "https://namesis.app/?daily=2026-03-15&c=IL&target=380",
      country: "IL",
      challenger: {
        dateKey: "2026-03-15",
        country: "IL",
        targetScore: 450,
        challengerName: "נועה",
      },
      onNotify: vi.fn(),
    });

    const comparison = handle.element.querySelector<HTMLElement>(
      "#daily-modal-challenge-comparison",
    );
    expect(comparison).not.toBeNull();
    expect(comparison?.dataset["challengeOutcome"]).toBe("loss");
    expect(comparison?.dataset["challengeDelta"]).toBe("-70");
    expect(comparison?.textContent).toContain("70");

    handle.close();
    container.remove();
  });

  it("opens the Daily Hub modal from #home-daily-card even when today's puzzle is unplayed and displays empty state", async () => {
    const dispose = mountNamesisApp(root);

    const hubBtn = root.querySelector<HTMLButtonElement>("#btn-daily-hub");
    expect(hubBtn).not.toBeNull();
    expect(hubBtn?.textContent).toContain("ארכיון וסטטיסטיקה");
    hubBtn?.click();

    await vi.waitFor(() => {
      expect(root.querySelector("#daily-hub-modal")).not.toBeNull();
    });

    const modal = root.querySelector<HTMLDialogElement>("#daily-hub-modal");
    expect(modal?.getAttribute("aria-modal")).toBe("true");
    expect(modal?.querySelector("#daily-hub-tablist")?.getAttribute("role")).toBe("tablist");
    expect(modal?.querySelector("#daily-hub-tab-stats")?.getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(modal?.querySelector("#daily-hub-stats-empty")).not.toBeNull();
    expect(modal?.querySelector<HTMLElement>("#daily-hub-panel-archive")?.hidden).toBe(true);

    dispose();
  });

  it("supports keyboard tab navigation, renders career stats + 6-tier rarity bars, and handles archive interactions", () => {
    const todayKey = "2026-05-12";
    const yesterdayKey = getPreviousDateKey(todayKey);
    const twoDaysAgoKey = getPreviousDateKey(yesterdayKey);

    recordDailyChallengeResult(
      {
        dateKey: twoDaysAgoKey,
        puzzleNumber: getDailyPuzzleNumber(twoDaysAgoKey),
        score: 340,
        rank: 2,
        rounds: ["very_rare", "rare", "familiar", "mainstream", "miss"],
      },
      Date.parse("2026-05-10T12:00:00Z"),
      "IL",
    );
    recordDailyChallengeResult(
      {
        dateKey: yesterdayKey,
        puzzleNumber: getDailyPuzzleNumber(yesterdayKey),
        score: 460,
        rank: 1,
        rounds: ["legendary", "legendary", "very_rare", "rare", "familiar"],
      },
      Date.parse("2026-05-11T12:00:00Z"),
      "IL",
    );

    const storage = loadDailyChallengeState(Date.parse("2026-05-12T12:00:00Z"), "IL");
    const onPlayDate = vi.fn();
    const onViewResult = vi.fn();

    const handle = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: todayKey,
      storage,
      onPlayDate,
      onViewResult,
    });

    const modal = handle.element;
    expect(modal.querySelector("#daily-stat-played")?.textContent).toContain("2");
    expect(modal.querySelector("#daily-stat-winrate")?.textContent).toContain("50%");
    expect(modal.querySelector("#daily-stat-current-streak")?.textContent).toContain("2");
    expect(modal.querySelector("#daily-stat-best-streak")?.textContent).toContain("2");
    expect(modal.querySelector("#daily-stat-avg-score")?.textContent).toContain("400");
    expect(modal.querySelector("#daily-stat-best-score")?.textContent).toContain("460");

    // Verify all 6 rarity tiers are rendered with accurate counts
    const expectedCounts: Record<string, string> = {
      legendary: "2",
      very_rare: "2",
      rare: "2",
      familiar: "2",
      mainstream: "1",
      miss: "1",
    };
    for (const [tier, expected] of Object.entries(expectedCounts)) {
      const row = modal.querySelector<HTMLElement>(`[data-rarity-tier="${tier}"]`);
      expect(row).not.toBeNull();
      expect(row?.dataset["rarityCount"]).toBe(expected);
    }

    // Keyboard switch to Archive tab using ArrowLeft
    const tabList = modal.querySelector<HTMLElement>("#daily-hub-tablist")!;
    const statsTab = modal.querySelector<HTMLButtonElement>("#daily-hub-tab-stats")!;
    const archiveTab = modal.querySelector<HTMLButtonElement>("#daily-hub-tab-archive")!;
    statsTab.focus();
    tabList.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));

    expect(archiveTab.getAttribute("aria-selected")).toBe("true");
    expect(statsTab.getAttribute("aria-selected")).toBe("false");
    expect(document.activeElement).toBe(archiveTab);
    expect(modal.querySelector<HTMLElement>("#daily-hub-panel-stats")?.hidden).toBe(true);
    expect(modal.querySelector<HTMLElement>("#daily-hub-panel-archive")?.hidden).toBe(false);

    // Archive grid has 30 bounded entries
    const archiveBtns = Array.from(
      modal.querySelectorAll<HTMLButtonElement>("#daily-hub-archive-grid button[data-date-key]"),
    );
    expect(archiveBtns).toHaveLength(DAILY_ARCHIVE_WINDOW_DAYS);
    expect(
      archiveBtns.every((btn) => {
        const key = btn.dataset["dateKey"] ?? "";
        return key >= DAILY_LAUNCH_DATE_KEY && key <= todayKey;
      }),
    ).toBe(true);

    // Completed date invokes onViewResult
    const completedBtn = modal.querySelector<HTMLButtonElement>(
      `#daily-hub-archive-grid button[data-date-key="${yesterdayKey}"]`,
    )!;
    expect(completedBtn.dataset["archiveStatus"]).toBe("completed");
    completedBtn.click();
    expect(onViewResult).toHaveBeenCalledWith(yesterdayKey);
    expect(onPlayDate).not.toHaveBeenCalled();

    // Reopen on Archive tab and click an unplayed date -> invokes onPlayDate
    const handle2 = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: todayKey,
      storage,
      initialTab: "archive",
      onPlayDate,
      onViewResult,
    });
    const unplayedDate = getPreviousDateKey(twoDaysAgoKey);
    const unplayedBtn = handle2.element.querySelector<HTMLButtonElement>(
      `#daily-hub-archive-grid button[data-date-key="${unplayedDate}"]`,
    )!;
    expect(unplayedBtn.dataset["archiveStatus"]).toBe("unplayed");
    unplayedBtn.click();
    expect(onPlayDate).toHaveBeenCalledWith(unplayedDate);
  });

  it("opens the Daily Hub via the Daily Summary modal shortcut and isolates IL vs US stats", async () => {
    const todayIl = getDailyDateKey(undefined, "IL");
    recordDailyChallengeResult(
      {
        dateKey: todayIl,
        puzzleNumber: getDailyPuzzleNumber(todayIl),
        score: 480,
        rank: 1,
        rounds: ["legendary", "legendary", "very_rare", "rare", "familiar"],
      },
      undefined,
      "IL",
    );

    const dispose = mountNamesisApp(root);

    // Open today's IL summary modal, then jump to Daily Hub via shortcut
    root.querySelector<HTMLButtonElement>("#btn-daily-challenge")?.click();
    await vi.waitFor(() => {
      expect(root.querySelector("#daily-summary-modal")).not.toBeNull();
    });
    const summaryHubBtn = root.querySelector<HTMLButtonElement>("#btn-daily-summary-hub");
    expect(summaryHubBtn).not.toBeNull();
    summaryHubBtn?.click();

    await vi.waitFor(() => {
      expect(root.querySelector("#daily-hub-modal")).not.toBeNull();
    });
    expect(root.querySelector("#daily-stat-played")?.textContent).toContain("1");
    expect(root.querySelector("#daily-hub-modal-title")?.textContent).toContain("ישראל");

    // Close modal, switch country to US, and reopen Daily Hub -> shows empty US namespace
    root.querySelector<HTMLButtonElement>('#daily-hub-modal button[aria-label*="סגירת"]')?.click();
    root.querySelector<HTMLButtonElement>("#btn-home-country-US")?.click();
    root.querySelector<HTMLButtonElement>("#btn-daily-hub")?.click();

    await vi.waitFor(() => {
      expect(root.querySelector("#daily-hub-modal")).not.toBeNull();
    });
    expect(root.querySelector("#daily-hub-modal-title")?.textContent).toContain("ארה״ב");
    expect(root.querySelector("#daily-hub-stats-empty")).not.toBeNull();

    // Launch an unplayed archive puzzle from the Archive tab
    root.querySelector<HTMLButtonElement>("#daily-hub-tab-archive")?.click();
    const unplayedPastBtn = root.querySelector<HTMLButtonElement>(
      '#daily-hub-archive-grid button[data-archive-status="unplayed"]:nth-of-type(2)',
    );
    expect(unplayedPastBtn).not.toBeNull();
    unplayedPastBtn?.click();

    // Verify daily session started (left home screen)
    expect(root.querySelector("#home-daily-card")).toBeNull();

    dispose();
  });
  it("renders createDailyRarityGrid with role=img, emoji-free aria-label, aria-hidden emoji span, and preserved textContent", () => {
    const grid = createDailyRarityGrid({
      id: "custom-grid",
      className: "select-all",
      rounds: ["legendary", "miss", "mainstream"],
      labelPrefix: "תוצאות",
    });

    expect(grid.tagName).toBe("DIV");
    expect(grid.id).toBe("custom-grid");
    expect(grid.className).toBe("select-all");
    expect(grid.getAttribute("role")).toBe("img");
    expect(grid.getAttribute("dir")).toBe("ltr");
    expect(grid.getAttribute("aria-label")).toBe(
      "תוצאות: סיבוב 1 אגדי, סיבוב 2 החמצה, סיבוב 3 נפוץ",
    );
    expect(grid.textContent).toBe("🟪⬛⬜");
    expect(grid.children).toHaveLength(1);
    expect(grid.firstElementChild?.tagName).toBe("SPAN");
    expect(grid.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
    expect(grid.firstElementChild?.textContent).toBe("🟪⬛⬜");

    const emptyGrid = createDailyRarityGrid({
      tag: "span",
      rounds: [],
    });
    expect(emptyGrid.tagName).toBe("SPAN");
    expect(emptyGrid.getAttribute("role")).toBe("img");
    expect(emptyGrid.getAttribute("aria-label")).toBe("טבלת נדירות: ללא סיבובים");
    expect(emptyGrid.textContent).toBe("");
  });

  it("renders English ordinal rank vs. bots in the Daily Summary modal while keeping Hebrew unchanged", async () => {
    const baseResult = {
      dateKey: "2026-02-11",
      puzzleNumber: 42,
      score: 360,
      rank: 2,
      rounds: ["legendary", "very_rare", "rare", "familiar", "mainstream"] as const,
      completedAt: 1770811200000,
    };

    // English LTR
    await setLocale("en");
    const enModal = openDailySummaryModal(root, {
      result: { ...baseResult, rounds: [...baseResult.rounds] },
      currentStreak: 2,
      bestStreak: 3,
      shareUrl: "https://namesis.app",
      onNotify: vi.fn(),
      country: "US",
    });
    expect(enModal.element.textContent).toContain("2nd Place vs. bots");
    expect(enModal.element.textContent).not.toContain("Place #2");
    enModal.close();

    const enRank4Modal = openDailySummaryModal(root, {
      result: { ...baseResult, rank: 4, rounds: [...baseResult.rounds] },
      currentStreak: 2,
      bestStreak: 3,
      shareUrl: "https://namesis.app",
      onNotify: vi.fn(),
      country: "US",
    });
    expect(enRank4Modal.element.textContent).toContain("4th Place vs. bots");
    enRank4Modal.close();

    // Hebrew RTL remains unchanged
    await setLocale("he");
    const heModal = openDailySummaryModal(root, {
      result: { ...baseResult, rounds: [...baseResult.rounds] },
      currentStreak: 2,
      bestStreak: 3,
      shareUrl: "https://namesis.app",
      onNotify: vi.fn(),
      country: "IL",
    });
    expect(heModal.element.textContent).toContain("מקום 2 מול הבוטים");
    heModal.close();
  });

  it("consolidates Daily Podium actions, routes Daily Hub button to stats for today and archive for archived runs, and omits countdown/streak on archived podium", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    Object.defineProperty(navigator, "share", {
      value: undefined,
      configurable: true,
    });

    const room = createRoomState("DAILY", { roundsCount: 5, country: "US" });
    room.phase = "podium";
    room.players["p1"] = {
      id: "p1",
      nickname: "Player",
      score: 215,
      isBot: false,
      isHost: true,
      connected: true,
      joinedMidRound: false,
      streak: 2,
      validRounds: 5,
      firstPlaceCount: 1,
      bestRarityCount: 120,
    };

    const onOpenDailyHubToday = vi.fn();
    const todayPodium = createPodiumScreen(
      room,
      "host",
      "p1",
      "https://namesis.app/",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onOpenDailyHub: onOpenDailyHubToday,
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
      {
        soloMode: true,
        locale: "en",
        suppressCelebration: true,
        dailyChallenge: {
          dateKey: "2026-12-29",
          puzzleNumber: 363,
          score: 215,
          streak: 2,
          bestStreak: 4,
          rounds: ["familiar", "familiar", "very_rare", "rare", "rare"],
          isArchive: false,
        },
      },
    );

    expect(todayPodium.element.querySelector("#btn-daily-podium-share")).not.toBeNull();
    expect(todayPodium.element.querySelector("#btn-share-summary")).toBeNull();
    expect(todayPodium.element.querySelector("#podium-daily-countdown")).not.toBeNull();
    expect(todayPodium.element.querySelector("#podium-daily-streak-pill")).not.toBeNull();
    expect(todayPodium.element.querySelector("#podium-daily-archive-pill")).toBeNull();
    expect(todayPodium.element.textContent).toContain("ET (US Eastern)");
    expect(todayPodium.element.textContent).not.toContain("(ET (US Eastern))");

    const todayHubBtn =
      todayPodium.element.querySelector<HTMLButtonElement>("#btn-podium-daily-hub");
    expect(todayHubBtn).not.toBeNull();
    todayHubBtn?.click();
    expect(onOpenDailyHubToday).toHaveBeenCalledWith("stats");
    todayPodium.dispose?.();

    const onOpenDailyHubArchive = vi.fn();
    const archivePodium = createPodiumScreen(
      room,
      "host",
      "p1",
      "https://namesis.app/",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onOpenDailyHub: onOpenDailyHubArchive,
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
      },
      {
        soloMode: true,
        locale: "en",
        suppressCelebration: true,
        dailyChallenge: {
          dateKey: "2026-12-28",
          puzzleNumber: 362,
          score: 215,
          streak: 2,
          bestStreak: 4,
          rounds: ["familiar", "familiar", "very_rare", "rare", "rare"],
          isArchive: true,
        },
      },
    );

    expect(archivePodium.element.querySelector("#btn-daily-podium-share")).not.toBeNull();
    expect(archivePodium.element.querySelector("#btn-share-summary")).toBeNull();
    expect(archivePodium.element.querySelector("#podium-daily-countdown")).toBeNull();
    expect(archivePodium.element.querySelector("#podium-daily-streak-pill")).toBeNull();
    expect(archivePodium.element.querySelector("#podium-daily-archive-pill")).not.toBeNull();

    const archiveHubBtn =
      archivePodium.element.querySelector<HTMLButtonElement>("#btn-podium-daily-hub");
    expect(archiveHubBtn).not.toBeNull();
    archiveHubBtn?.click();
    expect(onOpenDailyHubArchive).toHaveBeenCalledWith("archive");

    archivePodium.element.querySelector<HTMLButtonElement>("#btn-daily-podium-share")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedArchive = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(copiedArchive).toContain("Try to beat this archived Daily Challenge:");
    expect(copiedArchive).not.toContain("today's Daily Challenge");
    expect(copiedArchive).not.toContain("streak");
    archivePodium.dispose?.();
  });

  it("hides countdown and streak pill, routes Hub button to archive, and formats archive-aware share text in openDailySummaryModal", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    Object.defineProperty(navigator, "share", {
      value: undefined,
      configurable: true,
    });

    const onOpenDailyHub = vi.fn();
    const archiveHandle = openDailySummaryModal(root, {
      country: "US",
      locale: "en",
      isArchive: true,
      result: {
        dateKey: "2026-12-28",
        puzzleNumber: 362,
        score: 215,
        rank: 2,
        rounds: ["familiar", "familiar", "very_rare", "rare", "rare"],
        completedAt: Date.now(),
      },
      currentStreak: 4,
      bestStreak: 6,
      shareUrl: "https://namesis.app/?daily=2026-12-28&c=US&target=215",
      onNotify: vi.fn(),
      onOpenDailyHub,
    });

    expect(archiveHandle.element.querySelector("#daily-modal-countdown")).toBeNull();
    expect(archiveHandle.element.textContent).not.toContain("4 day streak");
    expect(archiveHandle.element.textContent).not.toContain("ET (US Eastern)");

    archiveHandle.element.querySelector<HTMLButtonElement>("#btn-daily-modal-share")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(copied).toContain("Try to beat this archived Daily Challenge:");
    expect(copied).not.toContain("today's Daily Challenge");
    expect(copied).not.toContain("streak");

    archiveHandle.element.querySelector<HTMLButtonElement>("#btn-daily-summary-hub")?.click();
    expect(onOpenDailyHub).toHaveBeenCalledWith("archive");

    const todayHandle = openDailySummaryModal(root, {
      country: "US",
      locale: "en",
      isArchive: false,
      result: {
        dateKey: "2026-12-29",
        puzzleNumber: 363,
        score: 280,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "familiar", "familiar"],
        completedAt: Date.now(),
      },
      currentStreak: 4,
      bestStreak: 6,
      shareUrl: "https://namesis.app/?daily=2026-12-29&c=US&target=280",
      onNotify: vi.fn(),
      onOpenDailyHub,
    });
    expect(todayHandle.element.querySelector("#daily-modal-countdown")).not.toBeNull();
    expect(todayHandle.element.textContent).toContain("ET (US Eastern)");
    expect(todayHandle.element.textContent).not.toContain("(ET (US Eastern))");
    todayHandle.close();
  });

  it("hides the redundant footer archive switch button in openDailyHubModal when Career Stats are empty", () => {
    const emptyStorage = loadDailyChallengeState(Date.parse("2026-05-12T12:00:00Z"), "US");
    const handle = openDailyHubModal(root, {
      country: "US",
      todayDateKey: "2026-05-12",
      storage: emptyStorage,
      initialTab: "stats",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });

    const emptyArchiveBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-daily-hub-empty-archive",
    );
    const footerSwitchBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-daily-hub-footer-switch",
    );
    expect(emptyArchiveBtn).not.toBeNull();
    expect(emptyArchiveBtn?.hidden).toBe(false);
    expect(footerSwitchBtn).not.toBeNull();
    expect(footerSwitchBtn?.hidden).toBe(true);

    // Switching to Archive tab reveals the footer button to switch back to Stats
    emptyArchiveBtn?.click();
    expect(footerSwitchBtn?.hidden).toBe(false);

    // Switching back to Stats tab hides the redundant footer button again
    footerSwitchBtn?.click();
    expect(footerSwitchBtn?.hidden).toBe(true);

    handle.close();
  });
});
