import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRoomState,
  DAILY_ARCHIVE_WINDOW_DAYS,
  DAILY_LAUNCH_DATE_KEY,
  getDailyDateKey,
  getDailyPuzzleNumber,
  getPreviousDateKey,
} from "@/engine";
import {
  clearDailyChallengeState,
  loadDailyChallengeState,
  recordDailyChallengeResult,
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
    clearDailyChallengeState("IL");
    clearDailyChallengeState("US");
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
    expect(podiumBullets).toHaveLength(1);
    expect(podiumBullets[0]?.getAttribute("aria-hidden")).toBe("true");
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

    podium.dispose?.();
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
});
