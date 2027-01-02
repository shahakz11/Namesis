import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { isValidResultsAutoAdvanceSec, resolveResultsAutoAdvanceSec } from "@/types";
import { isValidRoomState } from "@/typesValidators";
import {
  MOCK_INSIGHTS,
  MockBroadcastChannel,
  makeResultsRoom,
} from "../../tests/helpers/resultsAutoAdvanceTestHarness";
import { makePlayer } from "../../tests/helpers/roomFixtures";
import { nameInsightsDataLoader } from "./loaders/engineLoaders";
import { createLobbyScreen } from "./screens/lobby";
import { createResultsScreen } from "./screens/results";

describe("Results auto-advance settings, validation, UI controls, smart pause, and synced timer", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    MockBroadcastChannel.reset();
    vi.stubGlobal("BroadcastChannel", MockBroadcastChannel);
    root = document.createElement("div");
    document.body.replaceChildren(root);
    vi.spyOn(nameInsightsDataLoader, "load").mockResolvedValue({
      loadNameInsights: async (name: string) => MOCK_INSIGHTS[name] ?? null,
      preloadNameInsights: () => {},
      clearNameInsightsCache: () => {},
      isNameInsightsLoaded: () => true,
    } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    MockBroadcastChannel.reset();
    document.body.replaceChildren();
  });

  describe("resolveResultsAutoAdvanceSec & isValidRoomState", () => {
    it("resolves default TV mode (!hostPlays) to 15s and hostPlays/solo/daily to 0s unless overridden", () => {
      expect(resolveResultsAutoAdvanceSec({ hostPlays: false })).toBe(15);
      expect(resolveResultsAutoAdvanceSec({ hostPlays: true })).toBe(0);
      expect(resolveResultsAutoAdvanceSec({ hostPlays: false, resultsAutoAdvanceSec: 0 })).toBe(0);
      expect(resolveResultsAutoAdvanceSec({ hostPlays: false, resultsAutoAdvanceSec: 10 })).toBe(
        10,
      );
      expect(resolveResultsAutoAdvanceSec({ hostPlays: true, resultsAutoAdvanceSec: 20 })).toBe(20);
      expect(
        resolveResultsAutoAdvanceSec(
          { hostPlays: false, resultsAutoAdvanceSec: 15 },
          { soloMode: true },
        ),
      ).toBe(0);
      expect(
        resolveResultsAutoAdvanceSec(
          { hostPlays: false, resultsAutoAdvanceSec: 15 },
          { dailyChallenge: true },
        ),
      ).toBe(0);
    });

    it("validates resultsAutoAdvanceSec in isValidResultsAutoAdvanceSec and isValidRoomState", () => {
      expect(isValidResultsAutoAdvanceSec(0)).toBe(true);
      expect(isValidResultsAutoAdvanceSec(10)).toBe(true);
      expect(isValidResultsAutoAdvanceSec(15)).toBe(true);
      expect(isValidResultsAutoAdvanceSec(20)).toBe(true);
      expect(isValidResultsAutoAdvanceSec(5)).toBe(false);
      expect(isValidResultsAutoAdvanceSec("15")).toBe(false);
      expect(isValidResultsAutoAdvanceSec(null)).toBe(false);

      const validDefault = createRoomState("AB234");
      expect(isValidRoomState(validDefault)).toBe(true);

      const validExplicit = createRoomState("AB234", { resultsAutoAdvanceSec: 20 });
      expect(isValidRoomState(validExplicit)).toBe(true);

      const invalidRoom = createRoomState("AB234");
      (invalidRoom.settings as unknown as Record<string, unknown>)["resultsAutoAdvanceSec"] = 12;
      expect(isValidRoomState(invalidRoom)).toBe(false);
    });
  });

  describe("Lobby Results pacing radio pill group", () => {
    it("defaults to 15 שנ׳ in multiplayer TV mode, updates when hostPlays toggles, and emits onUpdateSettings", () => {
      const onUpdateSettings = vi.fn();
      const room = createRoomState("LBY99", { hostPlays: false });
      const lobby = createLobbyScreen(room, "host", null, "ready", "https://namesis.app/", "מארח", {
        onUpdateSettings,
        onToggleHostPlays: vi.fn(),
        onHostNicknameChange: vi.fn(),
        onAddBot: vi.fn(),
        onKickPlayer: vi.fn(),
        onStartGame: vi.fn(),
        onNotify: vi.fn(),
      });
      root.replaceChildren(lobby.element);

      const radios = Array.from(
        root.querySelectorAll<HTMLInputElement>('input[name="lobby-results-auto-advance"]'),
      );
      expect(radios).toHaveLength(4);
      expect(radios.map((r) => r.closest("label")?.textContent?.trim())).toEqual([
        "ידני",
        "10 שנ׳",
        "15 שנ׳",
        "20 שנ׳",
      ]);
      // Default TV mode (!hostPlays) selects 15s (index 2)
      expect(radios.map((r) => r.checked)).toEqual([false, false, true, false]);

      // Toggling hostPlays to true without explicit override resolves to manual (0)
      room.settings.hostPlays = true;
      lobby.patch(room, "ready");
      expect(radios.map((r) => r.checked)).toEqual([true, false, false, false]);

      // Selecting 10s emits onUpdateSettings({ resultsAutoAdvanceSec: 10 })
      radios[1]!.click();
      expect(onUpdateSettings).toHaveBeenCalledWith({ resultsAutoAdvanceSec: 10 });

      // Selecting manual emits onUpdateSettings({ resultsAutoAdvanceSec: 0 })
      radios[0]!.click();
      expect(onUpdateSettings).toHaveBeenCalledWith({ resultsAutoAdvanceSec: 0 });

      lobby.dispose();
    });

    it("omits Results pacing pills in solo Lobby", () => {
      const room = createRoomState("SOL99", { hostPlays: true });
      const lobby = createLobbyScreen(
        room,
        "host",
        "host_SOL99",
        "offline",
        "https://namesis.app/",
        "שחקן",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
        },
        { soloMode: true },
      );
      root.replaceChildren(lobby.element);
      expect(root.querySelectorAll('input[name="lobby-results-auto-advance"]')).toHaveLength(0);
      lobby.dispose();
    });
  });

  describe("Results screen dock, smart-pause hooks, and phone countdown", () => {
    it("fires onRevealComplete once, wires Pause/+10s/NextRound, and triggers smart pause on insights & kick arming", async () => {
      const onRevealComplete = vi.fn();
      const onTogglePauseAutoAdvance = vi.fn();
      const onExtendAutoAdvance = vi.fn();
      const onSmartPauseAutoAdvance = vi.fn();
      const onNextRound = vi.fn();

      const room = makeResultsRoom();
      const view = createResultsScreen(room, "host", null, new Map(), {
        onNextRound,
        onPlayCue: vi.fn(),
        onKickPlayer: vi.fn(),
        onRevealComplete,
        onTogglePauseAutoAdvance,
        onExtendAutoAdvance,
        onSmartPauseAutoAdvance,
      });
      root.replaceChildren(view.element);

      // Reveal not complete yet
      expect(onRevealComplete).not.toHaveBeenCalled();

      // Skip reveal -> fires onRevealComplete once
      const skipBtn = root.querySelector<HTMLButtonElement>("#btn-skip-reveal")!;
      skipBtn.click();
      expect(onRevealComplete).toHaveBeenCalledTimes(1);

      // Advancing timers after skip must not fire onRevealComplete again
      vi.advanceTimersByTime(5000);
      expect(onRevealComplete).toHaveBeenCalledTimes(1);

      // Host dock controls visible
      const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-results-pause-auto-advance")!;
      const extendBtn = root.querySelector<HTMLButtonElement>("#btn-results-extend-auto-advance")!;
      const nextBtn = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
      expect(pauseBtn.hidden).toBe(false);
      expect(extendBtn.hidden).toBe(false);

      // Simulate running timer update
      view.updateAutoAdvanceTimer(12_000, 15_000);
      expect(root.querySelector("#results-auto-advance-label")?.textContent).toBe(
        "הסיבוב הבא בעוד 12 שנ׳",
      );
      expect(root.querySelector<HTMLElement>("#results-auto-advance-bar")?.style.transform).toBe(
        "scaleX(0.8)",
      );

      pauseBtn.click();
      expect(onTogglePauseAutoAdvance).toHaveBeenCalledTimes(1);

      extendBtn.click();
      expect(onExtendAutoAdvance).toHaveBeenCalledTimes(1);

      // 1. Smart pause on Name Insights inspect button click
      const inspectBtn = root.querySelector<HTMLButtonElement>(
        'button[data-result-inspect-btn="true"]',
      )!;
      inspectBtn.click();
      expect(onSmartPauseAutoAdvance).toHaveBeenCalledWith("insights");

      // 2. Smart pause on winnerInsights switcher tab selection
      await Promise.resolve();
      const insightsSwitcherBtns = Array.from(
        root.querySelectorAll<HTMLButtonElement>("#winner-insights-card button[aria-pressed]"),
      );
      const secondTab = insightsSwitcherBtns.find(
        (b) => b.getAttribute("aria-pressed") === "false",
      );
      if (secondTab) {
        onSmartPauseAutoAdvance.mockClear();
        secondTab.click();
        expect(onSmartPauseAutoAdvance).toHaveBeenCalledWith("insights");
      }

      // 3. Smart pause on arming kick confirmation & clear on cancel/confirm
      const onClearAutoAdvanceKickPause = vi.fn();
      const onKickPlayer = vi.fn();
      const kickRoom = makeResultsRoom();
      const kickView = createResultsScreen(kickRoom, "host", null, new Map(), {
        onNextRound: vi.fn(),
        onPlayCue: vi.fn(),
        onKickPlayer,
        onSmartPauseAutoAdvance,
        onClearAutoAdvanceKickPause,
      });
      root.replaceChildren(kickView.element);
      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")!.click();

      onSmartPauseAutoAdvance.mockClear();
      const kickBtn = root.querySelector<HTMLButtonElement>('button[data-kick-btn="true"]')!;
      kickBtn.click();
      expect(onSmartPauseAutoAdvance).toHaveBeenCalledWith("kick");
      expect(onClearAutoAdvanceKickPause).not.toHaveBeenCalled();

      // Cancel kick -> clears kick pause reason
      const cancelKickBtn = root.querySelector<HTMLButtonElement>(
        "button[data-cancel-kick-player-id]",
      )!;
      cancelKickBtn.click();
      expect(onClearAutoAdvanceKickPause).toHaveBeenCalledTimes(1);

      // Re-arm and confirm kick -> kicks player and clears kick pause reason
      onClearAutoAdvanceKickPause.mockClear();
      root.querySelector<HTMLButtonElement>('button[data-kick-btn="true"]')!.click();
      const confirmKickBtn = root.querySelector<HTMLButtonElement>(
        "button[data-confirm-kick-player-id]",
      )!;
      confirmKickBtn.click();
      expect(onKickPlayer).toHaveBeenCalledTimes(1);
      expect(onClearAutoAdvanceKickPause).toHaveBeenCalledTimes(1);

      kickView.dispose();

      // Immediate advance CTA on original view
      root.replaceChildren(view.element);
      nextBtn.click();
      expect(onNextRound).toHaveBeenCalledTimes(1);

      view.dispose();
    });

    it("hides auto-advance dock in solo mode, daily mode, manual setting, and when canAdvance is false", () => {
      for (const scenario of [
        {
          name: "solo",
          room: makeResultsRoom(),
          options: { soloMode: true },
        },
        {
          name: "daily",
          room: makeResultsRoom(),
          options: { dailyChallenge: true },
        },
        {
          name: "manual",
          room: makeResultsRoom({
            settings: {
              ...makeResultsRoom().settings,
              resultsAutoAdvanceSec: 0,
            },
          }),
          options: {},
        },
        {
          name: "cannot advance (<2 players on non-final round)",
          room: makeResultsRoom({
            players: { p1: makePlayer({ id: "p1", nickname: "נועה", score: 120 }) },
          }),
          options: {},
        },
      ]) {
        const view = createResultsScreen(
          scenario.room,
          "host",
          null,
          new Map(),
          { onNextRound: vi.fn(), onPlayCue: vi.fn() },
          scenario.options,
        );
        root.replaceChildren(view.element);
        expect(
          root.querySelector<HTMLButtonElement>("#btn-results-pause-auto-advance")?.hidden,
          scenario.name,
        ).toBe(true);
        expect(
          root.querySelector<HTMLButtonElement>("#btn-results-extend-auto-advance")?.hidden,
          scenario.name,
        ).toBe(true);
        view.dispose();
      }
    });

    it("renders live countdown and paused state on non-host player phones", () => {
      const room = makeResultsRoom({
        roundRemainingMs: 11_000,
        roundTotalDurationMs: 15_000,
        roundEndsAt: Date.now() + 11_000,
        isPaused: false,
      });
      const view = createResultsScreen(room, "player", "p1", new Map(), {
        onNextRound: vi.fn(),
        onPlayCue: vi.fn(),
      });
      root.replaceChildren(view.element);

      expect(root.querySelector("#results-auto-advance-label")?.textContent).toBe(
        "הסיבוב הבא בעוד 11 שנ׳",
      );

      room.isPaused = true;
      room.roundRemainingMs = 9_000;
      room.roundEndsAt = null;
      view.patch(room);
      view.updateAutoAdvanceTimer(9_000, 15_000);
      expect(root.querySelector("#results-auto-advance-label")?.textContent).toBe(
        "המארח השהה את המעבר (9 שנ׳)",
      );

      view.dispose();
    });

    it("guards unchanged DOM and SVG writes across steady countdown ticks while updating all transitions", () => {
      let pauseReason: "insights" | "kick" | null = null;
      const room = makeResultsRoom({
        roundRemainingMs: 15_000,
        roundTotalDurationMs: 15_000,
        roundEndsAt: Date.now() + 15_000,
        isPaused: false,
      });
      const view = createResultsScreen(
        room,
        "host",
        null,
        new Map(),
        {
          onNextRound: vi.fn(),
          onPlayCue: vi.fn(),
        },
        {
          getAutoAdvancePauseReason: () => pauseReason,
        },
      );
      root.replaceChildren(view.element);

      // Complete reveal so nextRoundBtn has reveal-card-visible
      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();

      const bar = root.querySelector<HTMLElement>("#results-auto-advance-bar")!;
      const label = root.querySelector<HTMLElement>("#results-auto-advance-label")!;
      const caption = root.querySelector<HTMLElement>("#results-auto-advance-caption")!;
      const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-results-pause-auto-advance")!;
      const nextBtn = root.querySelector<HTMLButtonElement>("#btn-next-round")!;

      expect(bar.style.transform).toBe("scaleX(1)");
      expect(bar.style.width).toBe("");
      expect(nextBtn.classList.contains("reveal-card-visible")).toBe(true);

      const initialSvg = pauseBtn.querySelector("svg");
      expect(initialSvg).not.toBeNull();

      // Observe DOM mutations & SVG allocations over 100 steady 100ms ticks (10s)
      const records: MutationRecord[] = [];
      const observer = new MutationObserver((batch) => {
        records.push(...batch);
      });
      observer.observe(view.element, {
        attributes: true,
        childList: true,
        subtree: true,
        characterData: true,
        attributeOldValue: true,
      });
      const createElementNSSpy = vi.spyOn(document, "createElementNS");

      let styleTransformWrites = 0;
      for (let tick = 1; tick <= 100; tick += 1) {
        const prevTransform = bar.style.transform;
        view.updateAutoAdvanceTimer(15_000 - tick * 100, 15_000);
        if (bar.style.transform !== prevTransform) {
          styleTransformWrites += 1;
        }
      }
      records.push(...observer.takeRecords());
      observer.disconnect();

      expect(pauseBtn.querySelector("svg")).toBe(initialSvg);
      expect(createElementNSSpy).toHaveBeenCalledTimes(0);
      expect(styleTransformWrites).toBe(100);
      expect(bar.style.width).toBe("");
      expect(bar.style.transform).toBe("scaleX(0.333)");
      expect(records.length).toBeGreaterThanOrEqual(100);
      expect(records.length).toBeLessThanOrEqual(140);
      expect(nextBtn.classList.contains("reveal-card-visible")).toBe(true);
      expect(label.textContent).toBe("הסיבוב הבא בעוד 5 שנ׳");

      // Pause transition (manual)
      room.isPaused = true;
      room.roundRemainingMs = 5_000;
      room.roundEndsAt = null;
      view.patch(room);
      const pausedSvg = pauseBtn.querySelector("svg");
      expect(pausedSvg).not.toBeNull();
      expect(pausedSvg).not.toBe(initialSvg);
      expect(bar.dataset["paused"]).toBe("true");
      expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
      expect(pauseBtn.textContent).toContain("המשך");
      expect(label.textContent).toContain("מושהה");
      const manualCaption = caption.textContent;
      expect(manualCaption).toBeTruthy();

      // Pause reason transitions while isPaused stays true (caption updates, SVG preserved)
      pauseReason = "insights";
      view.updateAutoAdvanceTimer(5_000, 15_000);
      expect(caption.textContent).toContain("הושהה אוטומטית בצפייה בנתוני שם");
      expect(caption.textContent).not.toBe(manualCaption);
      expect(pauseBtn.querySelector("svg")).toBe(pausedSvg);

      pauseReason = "kick";
      view.updateAutoAdvanceTimer(5_000, 15_000);
      expect(caption.textContent).not.toContain("הושהה אוטומטית בצפייה בנתוני שם");
      expect(caption.textContent).not.toBe(manualCaption);
      expect(pauseBtn.querySelector("svg")).toBe(pausedSvg);

      pauseReason = null;
      view.updateAutoAdvanceTimer(5_000, 15_000);
      expect(caption.textContent).toBe(manualCaption);

      // Resume transition
      room.isPaused = false;
      room.roundEndsAt = Date.now() + 5_000;
      view.patch(room);
      const resumedSvg = pauseBtn.querySelector("svg");
      expect(resumedSvg).not.toBeNull();
      expect(resumedSvg).not.toBe(pausedSvg);
      expect(bar.dataset["paused"]).toBe("false");
      expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
      expect(pauseBtn.textContent).toContain("השהה");
      expect(caption.textContent).not.toBe(manualCaption);
      expect(label.textContent).toBe("הסיבוב הבא בעוד 5 שנ׳");

      // Dock active -> inactive -> active preserves reveal-card-visible
      const dockLabel = nextBtn.textContent;
      room.settings.resultsAutoAdvanceSec = 0;
      view.patch(room);
      expect(pauseBtn.hidden).toBe(true);
      expect(nextBtn.classList.contains("reveal-card-visible")).toBe(true);
      expect(nextBtn.textContent).not.toBe(dockLabel);

      room.settings.resultsAutoAdvanceSec = 15;
      view.patch(room);
      expect(pauseBtn.hidden).toBe(false);
      expect(nextBtn.classList.contains("reveal-card-visible")).toBe(true);
      expect(nextBtn.textContent).toBe(dockLabel);

      view.dispose();
    });
  });
});
