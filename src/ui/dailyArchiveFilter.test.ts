// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import { recordDailyChallengeResult } from "@/network/matchRecorder";
import { loadDailyChallengeState } from "@/network/storage/dailyHistory";
import * as announcer from "./announcer";
import { getActiveAnnouncerElement } from "./announcer";
import { openDailyHubModal } from "./modals";
import { createPodiumScreen } from "./screens/podium";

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

vi.mock("qrcode", () => ({
  default: {
    toCanvas: vi.fn(),
    toDataURL: vi.fn(async () => "data:image/png;base64,MOCK_QR"),
  },
}));

function recordCompletedDay(dateKey: string, puzzleNumber: number, score = 320): void {
  recordDailyChallengeResult(
    {
      dateKey,
      puzzleNumber,
      score,
      rank: 1,
      rounds: ["legendary", "rare", "rare", "familiar", "very_rare"],
    },
    Date.parse(`${dateKey}T12:00:00Z`),
    "IL",
  );
}

describe("Daily Hub Archive unplayed filter, quick-launch, and Archive Podium chaining", () => {
  let root: HTMLElement;

  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();
    await setLocale("en", { persist: false });
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    resetI18nForTests();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    root.remove();
    vi.restoreAllMocks();
  });

  it("dims completed days when Unplayed-only filter is active, preserves stable toggle label, and dispatches quick-launch", async () => {
    for (const locale of ["en", "he"] as const) {
      localStorage.clear();
      await setLocale(locale, { persist: false });
      recordCompletedDay("2026-01-05", 5, 410);
      recordCompletedDay("2026-01-03", 3, 290);

      const storage = loadDailyChallengeState(Date.parse("2026-01-05T15:00:00Z"), "IL");
      const onPlayDate = vi.fn();
      const handle = openDailyHubModal(root, {
        country: "IL",
        todayDateKey: "2026-01-05",
        storage,
        initialTab: "archive",
        onPlayDate,
        onViewResult: vi.fn(),
      });

      const dialog = handle.element;
      const toggleBtn = dialog.querySelector<HTMLButtonElement>("#daily-archive-unplayed-toggle")!;
      const playNextBtn = dialog.querySelector<HTMLButtonElement>("#daily-archive-play-next")!;
      const allCaughtUp = dialog.querySelector<HTMLElement>("#daily-archive-all-caught-up")!;

      expect(toggleBtn).not.toBeNull();
      expect(playNextBtn).not.toBeNull();
      expect(playNextBtn.hidden).toBe(false);
      expect(playNextBtn.dataset["nextUnplayedDateKey"]).toBe("2026-01-04");
      expect(allCaughtUp.hidden).toBe(true);

      const expectedLabel = t("modals.daily.unplayedOnlyFilter");
      expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");
      expect(toggleBtn.textContent?.trim()).toBe(expectedLabel);
      expect(toggleBtn.querySelector('svg[aria-hidden="true"]')).not.toBeNull();

      // Before enabling filter, completed day is not dimmed
      const completedCellBefore = dialog.querySelector<HTMLButtonElement>(
        'button[data-date-key="2026-01-05"]',
      )!;
      expect(completedCellBefore.dataset["archiveStatus"]).toBe("completed");
      expect(completedCellBefore.dataset["archiveDimmed"]).toBe("false");

      // Enable Unplayed-only filter
      toggleBtn.click();
      expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");
      expect(toggleBtn.textContent?.trim()).toBe(expectedLabel);

      const completedCellAfter = dialog.querySelector<HTMLButtonElement>(
        'button[data-date-key="2026-01-05"]',
      )!;
      const unplayedCellAfter = dialog.querySelector<HTMLButtonElement>(
        'button[data-date-key="2026-01-04"]',
      )!;
      expect(completedCellAfter.dataset["archiveDimmed"]).toBe("true");
      expect(completedCellAfter.className).toContain("namesis-muted-tile");
      expect(completedCellAfter.className).not.toMatch(/\bopacity-/);
      expect(unplayedCellAfter.dataset["archiveDimmed"]).toBe("false");
      // Selection automatically shifts off completed Jan 5 to unplayed Jan 4
      expect(unplayedCellAfter.getAttribute("aria-pressed")).toBe("true");

      // Quick-launch pill dispatches onPlayDate with next unplayed date
      playNextBtn.click();
      expect(onPlayDate).toHaveBeenCalledWith("2026-01-04");
    }
  });

  it("keeps keyboard navigation valid across unplayed days when Unplayed-only filter is active in LTR and RTL", async () => {
    for (const locale of ["en", "he"] as const) {
      localStorage.clear();
      await setLocale(locale, { persist: false });
      // Jan 1..5: complete Jan 3 and Jan 5, leaving Jan 1, Jan 2, Jan 4 unplayed
      recordCompletedDay("2026-01-05", 5);
      recordCompletedDay("2026-01-03", 3);

      const storage = loadDailyChallengeState(Date.parse("2026-01-05T15:00:00Z"), "IL");
      const handle = openDailyHubModal(root, {
        country: "IL",
        todayDateKey: "2026-01-05",
        storage,
        initialTab: "archive",
        onPlayDate: vi.fn(),
        onViewResult: vi.fn(),
      });

      const dialog = handle.element;
      dialog.querySelector<HTMLButtonElement>("#daily-archive-unplayed-toggle")!.click();

      const grid = dialog.querySelector<HTMLElement>("#daily-hub-archive-grid")!;
      const jan4 = grid.querySelector<HTMLButtonElement>('button[data-date-key="2026-01-04"]')!;
      expect(jan4.getAttribute("aria-pressed")).toBe("true");
      jan4.focus();

      // Stepping backward from Jan 4 should skip completed Jan 3 and land on unplayed Jan 2
      const prevArrow = locale === "he" ? "ArrowRight" : "ArrowLeft";
      jan4.dispatchEvent(new KeyboardEvent("keydown", { key: prevArrow, bubbles: true }));
      const jan2 = grid.querySelector<HTMLButtonElement>('button[data-date-key="2026-01-02"]')!;
      expect(jan2.getAttribute("aria-pressed")).toBe("true");

      // Home jumps to first unplayed day (Jan 1) and End jumps to last unplayed day (Jan 4)
      jan2.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
      expect(
        grid
          .querySelector<HTMLButtonElement>('button[data-date-key="2026-01-01"]')!
          .getAttribute("aria-pressed"),
      ).toBe("true");

      grid
        .querySelector<HTMLButtonElement>('button[data-date-key="2026-01-01"]')!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
      expect(
        grid
          .querySelector<HTMLButtonElement>('button[data-date-key="2026-01-04"]')!
          .getAttribute("aria-pressed"),
      ).toBe("true");

      handle.close();
    }
  });

  it("shows a one-tap jump to the nearest month with an unplayed puzzle when the active month has none", () => {
    // Complete all days in Feb 2026 (Feb 1..3 when today is Feb 3), leave Jan 2026 unplayed
    recordCompletedDay("2026-02-01", 32);
    recordCompletedDay("2026-02-02", 33);
    recordCompletedDay("2026-02-03", 34);

    const storage = loadDailyChallengeState(Date.parse("2026-02-03T15:00:00Z"), "IL");
    const handle = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: "2026-02-03",
      storage,
      initialTab: "archive",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });

    const dialog = handle.element;
    const banner = dialog.querySelector<HTMLElement>("#daily-archive-month-empty-banner")!;
    const jumpBtn = dialog.querySelector<HTMLButtonElement>("#daily-archive-jump-unplayed-month")!;
    expect(banner.hidden).toBe(true);
    expect(banner.getAttribute("role")).toBeNull();
    expect(banner.getAttribute("aria-live")).toBeNull();

    // Enable Unplayed-only filter while on completed Feb 2026
    const politeSpy = vi.spyOn(announcer, "announcePolite");
    dialog.querySelector<HTMLButtonElement>("#daily-archive-unplayed-toggle")!.click();
    expect(banner.hidden).toBe(false);
    expect(jumpBtn.dataset["targetMonthKey"]).toBe("2026-01");
    expect(politeSpy).toHaveBeenCalledTimes(1);
    expect(politeSpy.mock.calls[0]?.[0]).toContain(t("modals.daily.noUnplayedInMonth"));
    const activeScope = getActiveAnnouncerElement();
    expect(activeScope).not.toBeNull();
    expect(dialog.contains(activeScope)).toBe(true);
    const livePoliteText = Array.from(
      activeScope!.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'),
    )
      .map((slot) => slot.textContent?.trim() ?? "")
      .filter(Boolean)
      .join(" ");
    expect(livePoliteText).toContain(t("modals.daily.noUnplayedInMonth"));

    // Clicking jump button switches to Jan 2026 and selects Jan 31 (most recent unplayed)
    jumpBtn.click();
    expect(banner.hidden).toBe(true);
    const monthSelect = dialog.querySelector<HTMLSelectElement>("#daily-archive-month-select")!;
    expect(monthSelect.value).toBe("2026-01");
    expect(
      dialog
        .querySelector<HTMLButtonElement>('button[data-date-key="2026-01-31"]')!
        .getAttribute("aria-pressed"),
    ).toBe("true");

    handle.close();
  });

  it("hides Play Next Unplayed and shows an all-caught-up status when every archive puzzle is completed", () => {
    recordCompletedDay("2026-01-01", 1);
    recordCompletedDay("2026-01-02", 2);
    recordCompletedDay("2026-01-03", 3);

    const storage = loadDailyChallengeState(Date.parse("2026-01-03T15:00:00Z"), "IL");
    const handle = openDailyHubModal(root, {
      country: "IL",
      todayDateKey: "2026-01-03",
      storage,
      initialTab: "archive",
      onPlayDate: vi.fn(),
      onViewResult: vi.fn(),
    });

    const dialog = handle.element;
    const playNextBtn = dialog.querySelector<HTMLButtonElement>("#daily-archive-play-next")!;
    const allCaughtUp = dialog.querySelector<HTMLElement>("#daily-archive-all-caught-up")!;
    const emptyMonthBanner = dialog.querySelector<HTMLElement>(
      "#daily-archive-month-empty-banner",
    )!;

    expect(playNextBtn.hidden).toBe(true);
    expect(allCaughtUp.hidden).toBe(false);
    expect(allCaughtUp.getAttribute("role")).toBeNull();
    expect(allCaughtUp.getAttribute("aria-live")).toBeNull();
    expect(allCaughtUp.textContent).toContain(t("modals.daily.allCaughtUp"));

    // Enabling filter when all caught up keeps empty-month jump hidden (nowhere to jump)
    dialog.querySelector<HTMLButtonElement>("#daily-archive-unplayed-toggle")!.click();
    expect(emptyMonthBanner.hidden).toBe(true);

    handle.close();
  });

  it("renders primary Play Next Unplayed button above #btn-podium-daily-hub only on Archive Podium when an unplayed date exists", () => {
    const room = createRoomState("ARC01", { country: "IL", hostPlays: true, roundsCount: 5 });
    room.phase = "podium";
    room.round = 5;
    room.players["host_ARC01"] = {
      id: "host_ARC01",
      nickname: "Player",
      score: 360,
      isBot: false,
      isHost: true,
      connected: true,
      streak: 0,
      validRounds: 4,
      firstPlaceCount: 3,
      bestRarityCount: 12,
      joinedMidRound: false,
    };

    const onPlayNextUnplayed = vi.fn();
    const archivePodium = createPodiumScreen(
      room,
      "host",
      "host_ARC01",
      "https://namesis.app/",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
        onOpenDailyHub: vi.fn(),
        onPlayNextUnplayed,
      },
      {
        soloMode: true,
        suppressCelebration: true,
        dailyChallenge: {
          dateKey: "2026-01-03",
          puzzleNumber: 3,
          score: 360,
          streak: 0,
          bestStreak: 2,
          rounds: ["legendary", "rare", "rare", "familiar", "very_rare"],
          isArchive: true,
          nextUnplayedDateKey: "2026-01-02",
        },
      },
    );

    const nextBtn = archivePodium.element.querySelector<HTMLButtonElement>(
      "#btn-podium-play-next-unplayed",
    );
    const hubBtn = archivePodium.element.querySelector<HTMLButtonElement>("#btn-podium-daily-hub");
    expect(nextBtn).not.toBeNull();
    expect(hubBtn).not.toBeNull();
    // Primary Play Next Unplayed CTA is rendered above #btn-podium-daily-hub
    expect(
      Boolean(nextBtn!.compareDocumentPosition(hubBtn!) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    nextBtn!.click();
    expect(onPlayNextUnplayed).toHaveBeenCalledWith("2026-01-02");
    archivePodium.dispose?.();

    // Today's Daily Challenge (isArchive: false) must NOT render the button
    const todayPodium = createPodiumScreen(
      room,
      "host",
      "host_ARC01",
      "https://namesis.app/",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
        onOpenDailyHub: vi.fn(),
        onPlayNextUnplayed: vi.fn(),
      },
      {
        soloMode: true,
        suppressCelebration: true,
        dailyChallenge: {
          dateKey: "2026-01-05",
          puzzleNumber: 5,
          score: 360,
          streak: 1,
          bestStreak: 2,
          rounds: ["legendary", "rare", "rare", "familiar", "very_rare"],
          isArchive: false,
          nextUnplayedDateKey: "2026-01-04",
        },
      },
    );
    expect(todayPodium.element.querySelector("#btn-podium-play-next-unplayed")).toBeNull();
    todayPodium.dispose?.();

    // Archive Podium with nextUnplayedDateKey: null (all caught up) must NOT render the button
    const caughtUpPodium = createPodiumScreen(
      room,
      "host",
      "host_ARC01",
      "https://namesis.app/",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
        onOpenDailyHub: vi.fn(),
        onPlayNextUnplayed: vi.fn(),
      },
      {
        soloMode: true,
        suppressCelebration: true,
        dailyChallenge: {
          dateKey: "2026-01-03",
          puzzleNumber: 3,
          score: 360,
          streak: 0,
          bestStreak: 2,
          rounds: ["legendary", "rare", "rare", "familiar", "very_rare"],
          isArchive: true,
          nextUnplayedDateKey: null,
        },
      },
    );
    expect(caughtUpPodium.element.querySelector("#btn-podium-play-next-unplayed")).toBeNull();
    caughtUpPodium.dispose?.();
  });
});
