import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { registerEnCatalog, registerHeCatalog, resetI18nForTests, setLocale } from "@/i18n";
import { deferredEnCatalog } from "@/i18n/deferredEn";
import { deferredHeCatalog } from "@/i18n/deferredHe";
import { enCatalog } from "@/i18n/en";
import { loadDailyChallengeState } from "@/network/storage/dailyHistory";
import { mountNamesisApp } from "./app";
import { createDailyRolloverController } from "./dailyRollover";
import { openDailySummaryModal } from "./modals";
import { createHomeScreen } from "./screens/home";
import { createPodiumScreen } from "./screens/podium";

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

function setVisibilityState(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", {
    value: state,
    configurable: true,
  });
}

describe("createDailyRolloverController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setVisibilityState("visible");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("ticks every second and fires onRollover once at midnight without wrapping to 23:59:59", () => {
    // 2026-12-30T21:59:58Z = 2026-12-30 23:59:58 IST (UTC+2)
    vi.setSystemTime(new Date("2026-12-30T21:59:58.000Z"));
    const ticks: string[] = [];
    const onRollover = vi.fn();

    const controller = createDailyRolloverController({
      renderedDateKey: "2026-12-30",
      country: "IL",
      onTick: (formatted) => ticks.push(formatted),
      onRollover,
    });

    // +1s -> 23:59:59 IST (still 2026-12-30)
    vi.advanceTimersByTime(1_000);
    expect(ticks).toEqual(["00:00:01"]);
    expect(onRollover).not.toHaveBeenCalled();

    // +1s -> 00:00:00 IST on 2026-12-31 -> rollover fires, timer stops
    vi.advanceTimersByTime(1_000);
    expect(onRollover).toHaveBeenCalledTimes(1);
    expect(onRollover).toHaveBeenCalledWith("2026-12-31");
    expect(ticks.some((val) => val.startsWith("23:59"))).toBe(false);

    // Further ticks do not fire onTick or onRollover again
    vi.advanceTimersByTime(5_000);
    expect(onRollover).toHaveBeenCalledTimes(1);
    expect(ticks).toHaveLength(1);

    controller.dispose();
  });

  it("detects rollover on visibilitychange resume and ignores hidden transitions", () => {
    vi.setSystemTime(new Date("2026-12-30T21:55:00.000Z"));
    const onTick = vi.fn();
    const onRollover = vi.fn();

    const controller = createDailyRolloverController({
      renderedDateKey: "2026-12-30",
      country: "IL",
      onTick,
      onRollover,
    });

    // Advance system clock past midnight while tab is hidden (no interval tick needed)
    vi.setSystemTime(new Date("2026-12-30T22:05:00.000Z"));
    setVisibilityState("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(onRollover).not.toHaveBeenCalled();

    // Resume tab visibility -> immediate rollover detection
    setVisibilityState("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(onRollover).toHaveBeenCalledTimes(1);
    expect(onRollover).toHaveBeenCalledWith("2026-12-31");

    controller.dispose();
  });

  it("removes interval and visibilitychange listener on dispose", () => {
    vi.setSystemTime(new Date("2026-12-30T21:59:58.000Z"));
    const removeListenerSpy = vi.spyOn(document, "removeEventListener");
    const onTick = vi.fn();
    const onRollover = vi.fn();

    const controller = createDailyRolloverController({
      renderedDateKey: "2026-12-30",
      country: "IL",
      onTick,
      onRollover,
    });

    controller.dispose();
    expect(removeListenerSpy).toHaveBeenCalledWith("visibilitychange", expect.any(Function));

    // Advance past midnight and trigger visibilitychange -> nothing fires
    vi.advanceTimersByTime(5_000);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(onTick).not.toHaveBeenCalled();
    expect(onRollover).not.toHaveBeenCalled();

    removeListenerSpy.mockRestore();
  });

  it("pauses interval ticks while hidden and resumes immediately on visible for the same day", () => {
    // 2026-12-30T21:50:00Z = 23:50:00 IST (10 minutes until midnight)
    vi.setSystemTime(new Date("2026-12-30T21:50:00.000Z"));
    const ticks: string[] = [];
    const onRollover = vi.fn();

    const controller = createDailyRolloverController({
      renderedDateKey: "2026-12-30",
      country: "IL",
      onTick: (formatted) => ticks.push(formatted),
      onRollover,
    });

    vi.advanceTimersByTime(2_000);
    expect(ticks).toEqual(["00:09:59", "00:09:58"]);

    // Hide tab -> interval stops, zero ticks fire while hidden
    setVisibilityState("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(60_000);
    expect(ticks).toEqual(["00:09:59", "00:09:58"]);
    expect(onRollover).not.toHaveBeenCalled();

    // Return to visible -> immediate evaluate() plus resumed 1s ticks
    setVisibilityState("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(ticks).toEqual(["00:09:59", "00:09:58", "00:08:58"]);

    vi.advanceTimersByTime(2_000);
    expect(ticks).toEqual(["00:09:59", "00:09:58", "00:08:58", "00:08:57", "00:08:56"]);
    expect(onRollover).not.toHaveBeenCalled();

    controller.dispose();
  });

  it("does not start the interval when mounted while hidden and handles same-day resume or rollover on visible", () => {
    vi.setSystemTime(new Date("2026-12-30T21:55:00.000Z"));
    setVisibilityState("hidden");
    const onTick = vi.fn();
    const onRollover = vi.fn();

    const controller = createDailyRolloverController({
      renderedDateKey: "2026-12-30",
      country: "IL",
      onTick,
      onRollover,
    });

    vi.advanceTimersByTime(30_000);
    expect(onTick).not.toHaveBeenCalled();
    expect(onRollover).not.toHaveBeenCalled();

    // Becoming visible on the same day evaluates immediately and starts 1s ticks
    setVisibilityState("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(onTick).toHaveBeenCalledTimes(1);
    expect(onTick).toHaveBeenLastCalledWith("00:04:30", 270_000);

    vi.advanceTimersByTime(1_000);
    expect(onTick).toHaveBeenCalledTimes(2);
    expect(onTick).toHaveBeenLastCalledWith("00:04:29", 269_000);
    controller.dispose();

    // Mounted hidden and midnight passes before becoming visible -> fires onRollover once without starting ticks
    vi.setSystemTime(new Date("2026-12-30T21:59:50.000Z"));
    setVisibilityState("hidden");
    const onTick2 = vi.fn();
    const onRollover2 = vi.fn();
    const controller2 = createDailyRolloverController({
      renderedDateKey: "2026-12-30",
      country: "IL",
      onTick: onTick2,
      onRollover: onRollover2,
    });

    vi.advanceTimersByTime(20_000);
    expect(onTick2).not.toHaveBeenCalled();
    expect(onRollover2).not.toHaveBeenCalled();

    setVisibilityState("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(onRollover2).toHaveBeenCalledTimes(1);
    expect(onRollover2).toHaveBeenCalledWith("2026-12-31");
    expect(onTick2).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5_000);
    expect(onTick2).not.toHaveBeenCalled();
    expect(onRollover2).toHaveBeenCalledTimes(1);
    controller2.dispose();
  });

  it("bounds formatToParts() calls across repeated 1 Hz ticks and executes zero ticks while hidden", () => {
    vi.setSystemTime(new Date("2026-09-20T20:00:00.000Z")); // 23:00:00 IDT
    const formatSpy = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts");
    const onTick = vi.fn();
    const onRollover = vi.fn();

    const controller = createDailyRolloverController({
      renderedDateKey: "2026-09-20",
      country: "IL",
      onTick,
      onRollover,
    });

    try {
      // Cold start + 60 ticks in the same local day: bounded initial window resolution only
      vi.advanceTimersByTime(60_000);
      expect(onTick).toHaveBeenCalledTimes(60);
      expect(formatSpy.mock.calls.length).toBeLessThanOrEqual(60);

      // Next 60 steady-state ticks execute zero formatToParts() calls
      formatSpy.mockClear();
      vi.advanceTimersByTime(60_000);
      expect(onTick).toHaveBeenCalledTimes(120);
      expect(formatSpy).not.toHaveBeenCalled();

      // Hidden tab executes zero ticks and zero formatToParts() calls
      setVisibilityState("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      vi.advanceTimersByTime(120_000);
      expect(onTick).toHaveBeenCalledTimes(120);
      expect(formatSpy).not.toHaveBeenCalled();
      expect(onRollover).not.toHaveBeenCalled();
    } finally {
      formatSpy.mockRestore();
      controller.dispose();
    }
  });
});

describe("Daily UI midnight rollover, archive bestStreak hiding, and deep-link date bounds", () => {
  let root: HTMLElement;

  beforeEach(async () => {
    vi.useFakeTimers();
    setVisibilityState("visible");
    localStorage.clear();
    history.replaceState({}, "", "/");
    resetI18nForTests({ clearCatalogCache: true, clearExtraHeCatalog: true });
    registerHeCatalog(deferredHeCatalog);
    registerEnCatalog({ ...enCatalog, ...deferredEnCatalog });
    await setLocale("en");
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
    document.body.innerHTML = "";
    history.replaceState({}, "", "/");
    vi.useRealTimers();
  });

  it("triggers Home onDailyRollover on visibilitychange resume and cleans up on dispose", () => {
    vi.setSystemTime(new Date("2026-12-30T21:59:50.000Z"));
    const onDailyRollover = vi.fn();
    const removeListenerSpy = vi.spyOn(document, "removeEventListener");

    const view = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "Noa",
        initialAvatar: { emoji: "🦁", color: "amber" },
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
        errorField: null,
        selectedCountry: "IL",
        dailyChallenge: {
          dateKey: "2026-12-30",
          puzzleNumber: 364,
          currentStreak: 2,
          bestStreak: 4,
          country: "IL",
          todayResult: {
            dateKey: "2026-12-30",
            puzzleNumber: 364,
            score: 380,
            rank: 1,
            rounds: ["legendary", "very_rare", "rare", "familiar", "rare"],
            completedAt: Date.now(),
          },
        },
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
        onDailyRollover,
      },
    );
    root.appendChild(view.element);
    expect(view.element.querySelector("#home-daily-countdown")).not.toBeNull();

    vi.setSystemTime(new Date("2026-12-30T22:00:05.000Z"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(onDailyRollover).toHaveBeenCalledTimes(1);

    view.dispose?.();
    expect(removeListenerSpy).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    removeListenerSpy.mockRestore();
  });

  it("replaces Daily Podium countdown with Play Today's Daily CTA at midnight while preserving finished score", () => {
    vi.setSystemTime(new Date("2026-12-30T21:59:59.000Z"));
    const room = createRoomState("DAY01", {
      country: "IL",
      roundsCount: 5,
    });
    room.phase = "podium";
    room.players.p1 = {
      id: "p1",
      nickname: "Noa",
      score: 410,
      isBot: false,
      isHost: true,
      connected: true,
      joinedMidRound: false,
      streak: 3,
      validRounds: 5,
      firstPlaceCount: 3,
      bestRarityCount: 11,
    };

    const onPlayTodayDaily = vi.fn();
    const podium = createPodiumScreen(
      room,
      "host",
      "p1",
      "https://namesis.app",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
        onPlayTodayDaily,
      },
      {
        soloMode: true,
        locale: "en",
        suppressCelebration: true,
        dailyChallenge: {
          dateKey: "2026-12-30",
          puzzleNumber: 364,
          score: 410,
          streak: 3,
          bestStreak: 5,
          rounds: ["legendary", "very_rare", "rare", "familiar", "rare"],
          isArchive: false,
        },
      },
    );
    root.appendChild(podium.element);

    expect(podium.element.querySelector("#podium-daily-countdown")).not.toBeNull();
    expect(podium.element.querySelector("#btn-podium-daily-rollover")).toBeNull();

    // Advance 2 seconds past midnight IST -> rollover CTA replaces countdown
    vi.advanceTimersByTime(2_000);
    expect(podium.element.querySelector("#podium-daily-countdown")).toBeNull();
    const rolloverBtn = podium.element.querySelector<HTMLButtonElement>(
      "#btn-podium-daily-rollover",
    );
    expect(rolloverBtn).not.toBeNull();
    expect(rolloverBtn?.textContent).toContain("Play Today's Daily");
    // Finished score view remains intact until clicked
    expect(podium.element.querySelector("#podium-daily-summary-card")?.textContent).toContain(
      "410",
    );

    rolloverBtn?.click();
    expect(onPlayTodayDaily).toHaveBeenCalledTimes(1);

    podium.dispose?.();
  });

  it("replaces Daily Summary Modal countdown with Play Today's Daily CTA at midnight while preserving finished score", () => {
    vi.setSystemTime(new Date("2026-12-30T21:59:59.000Z"));
    const onPlayTodayDaily = vi.fn();
    const onClose = vi.fn();

    const handle = openDailySummaryModal(root, {
      country: "IL",
      locale: "en",
      isArchive: false,
      result: {
        dateKey: "2026-12-30",
        puzzleNumber: 364,
        score: 410,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "familiar", "rare"],
        completedAt: Date.now(),
      },
      currentStreak: 3,
      bestStreak: 5,
      shareUrl: "https://namesis.app/?daily=2026-12-30&c=IL&target=410",
      onNotify: vi.fn(),
      onPlayTodayDaily,
      onClose,
    });

    expect(handle.element.querySelector("#daily-modal-countdown")).not.toBeNull();
    expect(handle.element.querySelector("#btn-daily-modal-rollover")).toBeNull();

    vi.advanceTimersByTime(2_000);
    expect(handle.element.querySelector("#daily-modal-countdown")).toBeNull();
    const rolloverBtn = handle.element.querySelector<HTMLButtonElement>(
      "#btn-daily-modal-rollover",
    );
    expect(rolloverBtn).not.toBeNull();
    expect(rolloverBtn?.textContent).toContain("Play Today's Daily");
    expect(handle.element.textContent).toContain("410");
    expect(handle.element.textContent).not.toContain("23:59:");

    rolloverBtn?.click();
    expect(onPlayTodayDaily).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("hides career bestStreak on archived Daily Summary cards while keeping it on today's card", () => {
    vi.setSystemTime(new Date("2026-12-30T12:00:00.000Z"));

    const archiveHandle = openDailySummaryModal(root, {
      country: "IL",
      locale: "en",
      isArchive: true,
      result: {
        dateKey: "2026-12-27",
        puzzleNumber: 361,
        score: 325,
        rank: 2,
        rounds: ["very_rare", "rare", "rare", "familiar", "mainstream"],
        completedAt: Date.now(),
      },
      currentStreak: 3,
      bestStreak: 5,
      shareUrl: "https://namesis.app/?daily=2026-12-27&c=IL&target=325",
      onNotify: vi.fn(),
    });

    expect(archiveHandle.element.querySelector("#daily-modal-countdown")).toBeNull();
    expect(archiveHandle.element.textContent).not.toContain("3 day streak");
    expect(archiveHandle.element.textContent).not.toContain("Best streak: 5");
    expect(archiveHandle.element.textContent).toContain("325 pts");
    expect(archiveHandle.element.textContent).toContain("2nd Place vs. bots");
    archiveHandle.close();

    const todayHandle = openDailySummaryModal(root, {
      country: "IL",
      locale: "en",
      isArchive: false,
      result: {
        dateKey: "2026-12-30",
        puzzleNumber: 364,
        score: 410,
        rank: 1,
        rounds: ["legendary", "very_rare", "rare", "familiar", "rare"],
        completedAt: Date.now(),
      },
      currentStreak: 3,
      bestStreak: 5,
      shareUrl: "https://namesis.app/?daily=2026-12-30&c=IL&target=410",
      onNotify: vi.fn(),
    });

    expect(todayHandle.element.querySelector("#daily-modal-countdown")).not.toBeNull();
    expect(todayHandle.element.textContent).toContain("3 day streak");
    expect(todayHandle.element.textContent).toContain("Best streak: 5");
    todayHandle.close();
  });

  it("rejects pre-launch and future ?daily= deep links, clears URL params, shows localized toast, and stays on Home", async () => {
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));

    // 1. Future date in EN
    history.replaceState({}, "", "/?daily=2026-06-16&c=IL&target=300&by=Noa");
    const disposeFutureEn = mountNamesisApp(root, { locale: "en" });
    expect(window.location.search).toBe("");
    expect(document.body.textContent).toContain(
      "This Daily Challenge date isn't available yet in your timezone",
    );
    expect(root.querySelector("#home-daily-challenge-banner")).toBeNull();
    expect(root.querySelector("#daily-summary-modal")).toBeNull();
    expect(Object.keys(loadDailyChallengeState(Date.now(), "IL").history)).toHaveLength(0);
    disposeFutureEn();

    // 2. Pre-launch date in HE
    await setLocale("he");
    history.replaceState({}, "", "/?daily=2025-12-31&c=IL&target=300&by=Noa");
    const disposePreLaunchHe = mountNamesisApp(root, { locale: "he" });
    expect(window.location.search).toBe("");
    expect(document.body.textContent).toContain(
      "האתגר היומי של תאריך זה קדם להשקת המשחק ואינו זמין",
    );
    expect(root.querySelector("#home-daily-challenge-banner")).toBeNull();
    expect(root.querySelector("#daily-summary-modal")).toBeNull();
    expect(Object.keys(loadDailyChallengeState(Date.now(), "IL").history)).toHaveLength(0);
    disposePreLaunchHe();
  });
});
