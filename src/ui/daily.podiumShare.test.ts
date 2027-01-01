import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, t } from "@/i18n";
import { loadDailyChallengeState } from "@/network/storage/dailyHistory";
import { openDailyHubModal, openDailySummaryModal } from "./modals";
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
    localStorage.clear();
    window.history.replaceState(null, "", "/");
    root.remove();
    vi.restoreAllMocks();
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

    // Switching to Archive tab hides the Stats footer strip and shows the pinned selected-day bar
    emptyArchiveBtn?.click();
    expect(handle.element.querySelector<HTMLElement>("#daily-hub-stats-footer")?.hidden).toBe(true);
    expect(handle.element.querySelector<HTMLElement>("#daily-archive-selected-bar")?.hidden).toBe(
      false,
    );

    // Switching back to Stats tab restores the Stats footer strip and keeps the redundant switch button hidden
    handle.element.querySelector<HTMLButtonElement>("#daily-hub-tab-stats")?.click();
    expect(handle.element.querySelector<HTMLElement>("#daily-hub-stats-footer")?.hidden).toBe(
      false,
    );
    expect(handle.element.querySelector<HTMLElement>("#daily-archive-selected-bar")?.hidden).toBe(
      true,
    );
    expect(footerSwitchBtn?.hidden).toBe(true);

    handle.close();
  });

  it("renders the 4-button share row inside #podium-daily-summary-card with WhatsApp, Telegram, X, Copy/Share, and clean timer disposal", async () => {
    vi.useFakeTimers();
    const openSpy = vi.spyOn(window, "open").mockReturnValue({} as Window);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    Object.defineProperty(navigator, "share", {
      value: undefined,
      configurable: true,
    });

    try {
      const room = createRoomState("DAILY", { roundsCount: 5, country: "US" });
      room.phase = "podium";
      room.players["p1"] = {
        id: "p1",
        nickname: "Noa",
        score: 460,
        isBot: false,
        isHost: true,
        connected: true,
        joinedMidRound: false,
        streak: 4,
        validRounds: 5,
        firstPlaceCount: 4,
        bestRarityCount: 15,
      };
      room.rarestOverall = {
        name: "Zephaniah",
        count: 15,
        playerId: "p1",
        nickname: "Noa",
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
          suppressCelebration: true,
          locale: "en",
          dailyChallenge: {
            dateKey: "2026-12-30",
            puzzleNumber: 42,
            score: 460,
            streak: 4,
            bestStreak: 6,
            rounds: ["legendary", "very_rare", "rare", "familiar", "legendary"],
          },
        },
      );

      const card = podium.element.querySelector("#podium-daily-summary-card");
      const imageBtn = card?.querySelector<HTMLButtonElement>("#btn-daily-podium-share-image");
      const shareRow = card?.querySelector<HTMLElement>("#daily-podium-share-row");
      const whatsappBtn = shareRow?.querySelector<HTMLButtonElement>(
        "#btn-daily-podium-share-whatsapp",
      );
      const telegramBtn = shareRow?.querySelector<HTMLButtonElement>(
        "#btn-daily-podium-share-telegram",
      );
      const xBtn = shareRow?.querySelector<HTMLButtonElement>("#btn-daily-podium-share-x");
      const copyBtn = shareRow?.querySelector<HTMLButtonElement>("#btn-daily-podium-share");

      expect(card).not.toBeNull();
      expect(imageBtn).not.toBeNull();
      expect(shareRow).not.toBeNull();
      expect(whatsappBtn).not.toBeNull();
      expect(telegramBtn).not.toBeNull();
      expect(xBtn).not.toBeNull();
      expect(copyBtn).not.toBeNull();

      // Share row appears directly below the image share button wrapper
      expect(imageBtn?.parentElement?.nextElementSibling).toBe(shareRow);
      // Responsive 2x2 mobile -> 4-column desktop layout and >= 44px touch targets
      expect(shareRow?.className).toContain("grid-cols-2");
      expect(shareRow?.className).toContain("sm:grid-cols-4");
      for (const btn of [whatsappBtn, telegramBtn, xBtn, copyBtn]) {
        expect(btn?.className).toContain("min-h-[44px]");
        expect(btn?.className).toContain("min-w-[44px]");
      }
      // Non-daily share row is not duplicated
      expect(podium.element.querySelector("#podium-share-row")).toBeNull();

      // WhatsApp, Telegram, and X open encoded HTTPS intent URLs with noopener,noreferrer
      whatsappBtn?.click();
      telegramBtn?.click();
      xBtn?.click();

      expect(openSpy).toHaveBeenCalledTimes(3);
      const expectedUrl = "https://namesis.app/?daily=2026-12-30&c=US&target=460&by=Noa";

      const [waUrl, waTarget, waFeatures] = openSpy.mock.calls[0] ?? [];
      expect(waTarget).toBe("_blank");
      expect(waFeatures).toBe("noopener,noreferrer");
      expect(String(waUrl)).toMatch(/^https:\/\/wa\.me\/\?text=/);
      const waDecoded = decodeURIComponent(String(waUrl).split("?text=")[1] ?? "");
      expect(waDecoded).toContain("Namesis #42");
      expect(waDecoded).toContain("🟪🟨🟩🟦🟪");
      expect(waDecoded).toContain(expectedUrl);
      expect(waDecoded).not.toContain("Zephaniah");

      const [tgUrl, tgTarget, tgFeatures] = openSpy.mock.calls[1] ?? [];
      expect(tgTarget).toBe("_blank");
      expect(tgFeatures).toBe("noopener,noreferrer");
      expect(String(tgUrl)).toMatch(/^https:\/\/t\.me\/share\/url\?/);
      const tgParams = new URL(String(tgUrl)).searchParams;
      expect(tgParams.get("url")).toBe(expectedUrl);
      expect(tgParams.get("text")).toContain("Namesis #42");
      expect(tgParams.get("text")).toContain("🟪🟨🟩🟦🟪");

      const [xUrl, xTarget, xFeatures] = openSpy.mock.calls[2] ?? [];
      expect(xTarget).toBe("_blank");
      expect(xFeatures).toBe("noopener,noreferrer");
      expect(String(xUrl)).toMatch(/^https:\/\/x\.com\/intent\/tweet\?/);
      const xParams = new URL(String(xUrl)).searchParams;
      expect(xParams.get("url")).toBe(expectedUrl);
      expect(xParams.get("text")).toContain("Namesis #42");
      expect(xParams.get("text")).toContain("🟪🟨🟩🟦🟪");

      // Primary button copies summary, sets copied feedback, and notifies podium.copiedDaily
      copyBtn?.click();
      await vi.waitFor(() => {
        expect(onNotify).toHaveBeenCalledWith(t("podium.copiedDaily"));
      });
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(copyBtn?.dataset.copied).toBe("true");

      // Disposing clears the pending copy feedback timer cleanly without resetting after dispose
      podium.dispose?.();
      await vi.advanceTimersByTimeAsync(2500);
      expect(copyBtn?.dataset.copied).toBe("true");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      openSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("wires Web Share and copyFailed notification on the daily podium share row", async () => {
    const shareSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "share", {
      value: shareSpy,
      configurable: true,
    });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });

    const room = createRoomState("DAILY", { roundsCount: 5, country: "IL" });
    room.phase = "podium";
    room.players["p1"] = {
      id: "p1",
      nickname: "שחקן",
      score: 380,
      isBot: false,
      isHost: true,
      connected: true,
      joinedMidRound: false,
      streak: 0,
      validRounds: 5,
      firstPlaceCount: 3,
      bestRarityCount: 20,
    };

    const onNotify = vi.fn();
    const archivePodium = createPodiumScreen(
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
        suppressCelebration: true,
        dailyChallenge: {
          dateKey: "2026-12-20",
          puzzleNumber: 32,
          score: 380,
          streak: 0,
          bestStreak: 3,
          rounds: ["legendary", "rare", "rare", "familiar", "miss"],
          isArchive: true,
        },
      },
    );

    expect(archivePodium.element.querySelector("#daily-podium-share-row")).not.toBeNull();
    archivePodium.element.querySelector<HTMLButtonElement>("#btn-daily-podium-share")?.click();
    await vi.waitFor(() => {
      expect(shareSpy).toHaveBeenCalledTimes(1);
    });
    expect(onNotify).not.toHaveBeenCalled();
    archivePodium.dispose?.();

    // When native share is absent and clipboard fails, onFailed notifies podium.copyFailed
    Object.defineProperty(navigator, "share", {
      value: undefined,
      configurable: true,
    });
    const fallbackPodium = createPodiumScreen(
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
        suppressCelebration: true,
        dailyChallenge: {
          dateKey: "2026-12-20",
          puzzleNumber: 32,
          score: 380,
          streak: 0,
          bestStreak: 3,
          rounds: ["legendary", "rare", "rare", "familiar", "miss"],
          isArchive: true,
        },
      },
    );

    fallbackPodium.element.querySelector<HTMLButtonElement>("#btn-daily-podium-share")?.click();
    await vi.waitFor(() => {
      expect(onNotify).toHaveBeenCalledWith(t("podium.copyFailed"));
    });
    fallbackPodium.dispose?.();
  });
});
