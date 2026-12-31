import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale } from "@/i18n";
import {
  isValidResultsAutoAdvanceSec,
  isValidRoomState,
  type Player,
  type RoomState,
  type RoundResult,
  resolveResultsAutoAdvanceSec,
} from "@/types";
import type { NameInsights } from "../data/nameInsights";
import { getActiveAnnouncerElement, mountAnnouncerScope } from "./announcer";
import { mountNamesisApp } from "./app";
import { nameInsightsDataLoader } from "./loaders/engineLoaders";
import { createLobbyScreen } from "./screens/lobby";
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

// Keep BroadcastChannel E2E tests 100% hermetic (no real PeerJS WebSocket connections)
vi.mock("peerjs", () => ({
  default: class MockPeer {
    readonly id: string;
    destroyed = false;
    disconnected = false;
    constructor(idOrOptions?: string | Record<string, unknown>) {
      this.id = typeof idOrOptions === "string" ? idOrOptions : "mock-peer";
    }
    on(): this {
      return this;
    }
    connect() {
      return {
        open: false,
        send: vi.fn(),
        close: vi.fn(),
        on: vi.fn(),
      };
    }
    reconnect(): void {}
    destroy(): void {
      this.destroyed = true;
    }
  },
}));

const MOCK_INSIGHTS: Record<string, NameInsights> = {
  אדר: {
    name: "אדר",
    total: 42,
    gender: { male: 20, female: 22 },
    sectors: { jewish: 42, muslim: 0, christian: 0, druze: 0 },
    peakYear: 2018,
    peakYearCount: 8,
    decades: [
      { label: "2000-2009", shortLabel: "2000'", startYear: 2000, endYear: 2009, count: 10 },
      { label: "2010-2019", shortLabel: "2010'", startYear: 2010, endYear: 2019, count: 22 },
      { label: "2020-2024", shortLabel: "2020+", startYear: 2020, endYear: 2024, count: 10 },
    ],
  },
  איתמר: {
    name: "איתמר",
    total: 1240,
    gender: { male: 1240, female: 0 },
    sectors: { jewish: 1240, muslim: 0, christian: 0, druze: 0 },
    peakYear: 2015,
    peakYearCount: 180,
    decades: [
      { label: "2000-2009", shortLabel: "2000'", startYear: 2000, endYear: 2009, count: 350 },
      { label: "2010-2019", shortLabel: "2010'", startYear: 2010, endYear: 2019, count: 550 },
      { label: "2020-2024", shortLabel: "2020+", startYear: 2020, endYear: 2024, count: 340 },
    ],
  },
};

function makePlayer(overrides: Partial<Player> & { id: string; nickname: string }): Player {
  return {
    score: 0,
    isBot: false,
    isHost: false,
    connected: true,
    joinedMidRound: false,
    streak: 0,
    validRounds: 0,
    firstPlaceCount: 0,
    bestRarityCount: null,
    ...overrides,
  };
}

function makeResultsRoom(overrides?: Partial<RoomState>): RoomState {
  const room = createRoomState("TV123", {
    hostPlays: false,
    roundsCount: 3,
    roundDurationSec: 30,
  });
  room.phase = "results";
  room.round = 1;
  room.roundRemainingMs = 0;
  room.roundTotalDurationMs = 0;
  room.roundEndsAt = null;
  room.isPaused = false;
  room.players = {
    p1: makePlayer({ id: "p1", nickname: "נועה", score: 120 }),
    p2: makePlayer({ id: "p2", nickname: "איתי", score: 70 }),
  };
  const results: RoundResult[] = [
    {
      playerId: "p1",
      nickname: "נועה",
      submittedName: "אדר",
      canonicalName: "אדר",
      count: 42,
      status: "valid",
      rank: 1,
      basePoints: 100,
      rarityBonus: 20,
      points: 120,
      rarityTier: "legendary",
      rarityPct: 95,
      source: "local_db",
    },
    {
      playerId: "p2",
      nickname: "איתי",
      submittedName: "איתמר",
      canonicalName: "איתמר",
      count: 1240,
      status: "valid",
      rank: 2,
      basePoints: 70,
      rarityBonus: 0,
      points: 70,
      rarityTier: "rare",
      rarityPct: 72,
      source: "local_db",
    },
  ];
  room.roundResults[1] = results;
  return { ...room, ...overrides };
}

class MockBroadcastChannel {
  static channels = new Map<string, Set<MockBroadcastChannel>>();
  readonly name: string;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  private listeners = new Set<(ev: MessageEvent) => void>();

  constructor(name: string) {
    this.name = name;
    const set = MockBroadcastChannel.channels.get(name) ?? new Set();
    set.add(this);
    MockBroadcastChannel.channels.set(name, set);
  }

  addEventListener(type: string, cb: (ev: MessageEvent) => void): void {
    if (type === "message") this.listeners.add(cb);
  }

  removeEventListener(type: string, cb: (ev: MessageEvent) => void): void {
    if (type === "message") this.listeners.delete(cb);
  }

  postMessage(data: unknown): void {
    const peers = MockBroadcastChannel.channels.get(this.name);
    if (!peers) return;
    const cloned = structuredClone(data);
    for (const peer of peers) {
      if (peer === this) continue;
      const ev = { data: structuredClone(cloned) } as MessageEvent;
      peer.onmessage?.(ev);
      for (const listener of peer.listeners) {
        listener(ev);
      }
    }
  }

  close(): void {
    MockBroadcastChannel.channels.get(this.name)?.delete(this);
    this.listeners.clear();
    this.onmessage = null;
  }

  static reset(): void {
    MockBroadcastChannel.channels.clear();
  }
}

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

  describe("End-to-end host <-> player synced Results auto-advance via mountNamesisApp", () => {
    it("starts 15s synced timer after reveal, syncs Pause/Resume/+10s to player phone, smart-pauses, and advances once at 0", async () => {
      const hostRoot = document.createElement("div");
      const playerRoot = document.createElement("div");
      document.body.replaceChildren(hostRoot, playerRoot);

      const disposeHost = mountNamesisApp(hostRoot);
      const disposePlayer = mountNamesisApp(playerRoot);

      try {
        // 1. Host creates multiplayer room (default hostPlays: false -> 15s auto-advance)
        const createBtn = hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")!;
        createBtn.click();
        await vi.advanceTimersByTimeAsync(100);

        const roomCode = hostRoot.textContent?.match(/\b([A-HJ-NP-Z2-9]{5})\b/)?.[1] ?? "";
        expect(roomCode).toMatch(/^[A-HJ-NP-Z2-9]{5}$/);

        // Verify Lobby defaults to 15 שנ׳
        const checkedAuto = hostRoot.querySelector<HTMLInputElement>(
          'input[name="lobby-results-auto-advance"]:checked',
        );
        expect(checkedAuto?.value).toBe("15");

        // Add 1 bot + join 1 player phone via BroadcastChannel
        hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
        await vi.advanceTimersByTimeAsync(50);

        const joinCodeInput = playerRoot.querySelector<HTMLInputElement>("#inp-room")!;
        const joinNickInput = playerRoot.querySelector<HTMLInputElement>("#inp-nick")!;
        joinCodeInput.value = roomCode;
        joinCodeInput.dispatchEvent(new Event("input", { bubbles: true }));
        joinNickInput.value = "נועה";
        joinNickInput.dispatchEvent(new Event("input", { bubbles: true }));
        playerRoot.querySelector<HTMLButtonElement>("#btn-join-room")!.click();
        await vi.advanceTimersByTimeAsync(200);

        // Start game
        hostRoot.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
        // Wait through 3s countdown -> input phase
        await vi.advanceTimersByTimeAsync(3500);

        // Player submits a valid Israeli name
        const nameInput = playerRoot.querySelector<HTMLInputElement>("#inp-guess")!;
        expect(nameInput).not.toBeNull();
        nameInput.value = "אדר";
        nameInput.dispatchEvent(new Event("input", { bubbles: true }));
        playerRoot.querySelector<HTMLButtonElement>("#btn-submit-guess")!.click();

        // Wait for bot fast-forward & scoring -> Results screen on both
        for (let i = 0; i < 40; i += 1) {
          if (hostRoot.querySelector("h1")?.textContent?.includes("חשיפת הנדירות")) break;
          await vi.advanceTimersByTimeAsync(100);
        }
        expect(hostRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");
        expect(playerRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");

        // Complete reveal on host & player right away
        hostRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        playerRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        await vi.advanceTimersByTimeAsync(50);

        // Both Host and Player Phone should show synced 15s countdown
        expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "הסיבוב הבא בעוד 15 שנ׳",
        );
        expect(playerRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "הסיבוב הבא בעוד 15 שנ׳",
        );

        // Advance 3 seconds -> ~12s remaining
        await vi.advanceTimersByTimeAsync(3000);
        expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "12 שנ׳",
        );
        expect(playerRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "12 שנ׳",
        );

        // Click Pause on Host -> freezes both Host and Player Phone
        const pauseBtn = hostRoot.querySelector<HTMLButtonElement>(
          "#btn-results-pause-auto-advance",
        )!;
        pauseBtn.click();
        await vi.advanceTimersByTimeAsync(50);
        expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "מושהה",
        );
        expect(pauseBtn.textContent).toContain("המשך");
        expect(playerRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "המארח השהה את המעבר",
        );

        // Advancing 5 seconds while paused must NOT advance or decrement timer
        await vi.advanceTimersByTimeAsync(5000);
        expect(hostRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");
        expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "12 שנ׳",
        );

        // Click +10 שנ׳ while paused -> jumps from 12s to 22s
        hostRoot.querySelector<HTMLButtonElement>("#btn-results-extend-auto-advance")!.click();
        await vi.advanceTimersByTimeAsync(50);
        expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "22 שנ׳",
        );
        expect(playerRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "22 שנ׳",
        );

        // Resume -> timer resumes running
        pauseBtn.click();
        await vi.advanceTimersByTimeAsync(1000);
        expect(pauseBtn.textContent).toContain("השהה");
        expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "21 שנ׳",
        );

        // Smart pause via Name Insights inspect button
        const inspectBtn = hostRoot.querySelector<HTMLButtonElement>(
          'button[data-result-inspect-btn="true"]',
        );
        if (inspectBtn) {
          inspectBtn.click();
          await vi.advanceTimersByTimeAsync(50);
          expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
            "מושהה",
          );
          expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toContain(
            "הושהה אוטומטית בצפייה בנתוני שם",
          );
          expect(pauseBtn.textContent).toContain("המשך");
          // Resume again
          pauseBtn.click();
          await vi.advanceTimersByTimeAsync(50);
        }

        // Let remaining ~21s elapse -> transitions ONCE to Round 2 countdown/input (NOT Round 3!)
        await vi.advanceTimersByTimeAsync(22_000);
        const hostText = hostRoot.textContent ?? "";
        expect(hostText).toContain("סיבוב 2");
        expect(hostText).not.toContain("סיבוב 3");
      } finally {
        disposeHost();
        disposePlayer();
      }
    });

    it("cancels the results timer on immediate #btn-next-round click and resets isPaused cleanly", async () => {
      const hostRoot = document.createElement("div");
      document.body.replaceChildren(hostRoot);
      const disposeHost = mountNamesisApp(hostRoot);

      try {
        hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.advanceTimersByTimeAsync(100);

        hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
        hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
        await vi.advanceTimersByTimeAsync(50);
        hostRoot.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

        for (let i = 0; i < 400; i += 1) {
          if (hostRoot.querySelector("h1")?.textContent?.includes("חשיפת הנדירות")) break;
          await vi.advanceTimersByTimeAsync(100);
        }
        expect(hostRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");

        hostRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        await vi.advanceTimersByTimeAsync(50);

        // Pause first so we verify isPaused resets on transition out of Results
        hostRoot.querySelector<HTMLButtonElement>("#btn-results-pause-auto-advance")!.click();
        await vi.advanceTimersByTimeAsync(50);
        expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "מושהה",
        );

        // Advance immediately via #btn-next-round
        hostRoot.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
        await vi.advanceTimersByTimeAsync(3500);

        // Should now be in Round 2 Input (not paused!)
        expect(hostRoot.textContent).toContain("סיבוב 2");
        const inputPauseBtn = hostRoot.querySelector<HTMLButtonElement>("#btn-toggle-pause");
        expect(inputPauseBtn?.getAttribute("aria-pressed")).toBeNull();
        expect(inputPauseBtn?.textContent).toContain("השהה סיבוב");
      } finally {
        disposeHost();
      }
    });

    it("does not auto-advance when Lobby pacing is set to ידני (0)", async () => {
      const hostRoot = document.createElement("div");
      document.body.replaceChildren(hostRoot);
      const disposeHost = mountNamesisApp(hostRoot);

      try {
        hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.advanceTimersByTimeAsync(100);

        // Select manual (0) in Lobby
        const manualRadio = hostRoot.querySelector<HTMLInputElement>(
          'input[name="lobby-results-auto-advance"][value="0"]',
        )!;
        manualRadio.click();
        await vi.advanceTimersByTimeAsync(50);

        // Add 2 bots and start game
        hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
        hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
        await vi.advanceTimersByTimeAsync(50);
        hostRoot.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

        // Wait through countdown + bot submissions -> Results
        await vi.advanceTimersByTimeAsync(35_000);
        expect(hostRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");

        hostRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        await vi.advanceTimersByTimeAsync(20_000);

        // Still on Round 1 Results because manual mode never auto-advances
        expect(hostRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");
        expect(
          hostRoot.querySelector<HTMLButtonElement>("#btn-results-pause-auto-advance")?.hidden,
        ).toBe(true);
      } finally {
        disposeHost();
      }
    });

    it("stops Results auto-advance and clears remote guest paused state when kicking down to 1 active player", async () => {
      const hostRoot = document.createElement("div");
      const guest1Root = document.createElement("div");
      const guest2Root = document.createElement("div");
      document.body.replaceChildren(hostRoot, guest1Root, guest2Root);

      const disposeHost = mountNamesisApp(hostRoot);
      const disposeGuest1 = mountNamesisApp(guest1Root);
      const disposeGuest2 = mountNamesisApp(guest2Root);

      try {
        hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.advanceTimersByTimeAsync(100);

        const roomCode = hostRoot.textContent?.match(/\b([A-HJ-NP-Z2-9]{5})\b/)?.[1] ?? "";
        expect(roomCode).toMatch(/^[A-HJ-NP-Z2-9]{5}$/);

        const joinGuest = (guestRoot: HTMLElement, nickname: string): void => {
          const codeInput = guestRoot.querySelector<HTMLInputElement>("#inp-room")!;
          const nickInput = guestRoot.querySelector<HTMLInputElement>("#inp-nick")!;
          codeInput.value = roomCode;
          codeInput.dispatchEvent(new Event("input", { bubbles: true }));
          nickInput.value = nickname;
          nickInput.dispatchEvent(new Event("input", { bubbles: true }));
          guestRoot.querySelector<HTMLButtonElement>("#btn-join-room")!.click();
        };

        joinGuest(guest1Root, "נועה");
        await vi.advanceTimersByTimeAsync(150);
        // Clear shared jsdom localStorage so guest2 receives a distinct player ID
        localStorage.clear();
        joinGuest(guest2Root, "איתי");
        await vi.advanceTimersByTimeAsync(150);

        // Start game and submit guesses for both guests
        hostRoot.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
        await vi.advanceTimersByTimeAsync(3500);

        for (const [guestRoot, guess] of [
          [guest1Root, "אדר"],
          [guest2Root, "איתמר"],
        ] as const) {
          const inp = guestRoot.querySelector<HTMLInputElement>("#inp-guess")!;
          inp.value = guess;
          inp.dispatchEvent(new Event("input", { bubbles: true }));
          guestRoot.querySelector<HTMLButtonElement>("#btn-submit-guess")!.click();
        }

        for (let i = 0; i < 40; i += 1) {
          if (hostRoot.querySelector("h1")?.textContent?.includes("חשיפת הנדירות")) break;
          await vi.advanceTimersByTimeAsync(100);
        }
        expect(hostRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");
        expect(guest1Root.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");

        // Skip reveal so auto-advance starts
        hostRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        guest1Root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        await vi.advanceTimersByTimeAsync(50);

        expect(guest1Root.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "הסיבוב הבא בעוד 15 שנ׳",
        );

        // Host arms kick on איתי -> smart-pauses auto-advance on both host and remaining guest
        const itaiRow = Array.from(
          hostRoot.querySelectorAll<HTMLLIElement>("[data-leaderboard-player-id]"),
        ).find((li) => li.textContent?.includes("איתי"))!;
        expect(itaiRow).toBeDefined();
        itaiRow.querySelector<HTMLButtonElement>('button[data-kick-btn="true"]')!.click();
        await vi.advanceTimersByTimeAsync(50);

        expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
          "הטיימר הושהה אוטומטית בזמן אישור הסרת שחקן",
        );
        expect(guest1Root.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "המארח השהה את המעבר",
        );

        // Host confirms kick on איתי -> only 1 active player (נועה) remains on Round 1
        hostRoot.querySelector<HTMLButtonElement>("button[data-confirm-kick-player-id]")!.click();
        await vi.advanceTimersByTimeAsync(100);

        // Host hides dock controls and disables next round
        expect(
          hostRoot.querySelector<HTMLButtonElement>("#btn-results-pause-auto-advance")?.hidden,
        ).toBe(true);
        expect(
          hostRoot.querySelector<HTMLButtonElement>("#btn-results-extend-auto-advance")?.hidden,
        ).toBe(true);
        expect(hostRoot.querySelector<HTMLButtonElement>("#btn-next-round")?.disabled).toBe(true);

        // Remaining guest exits "Host paused (Xs)" and shows waiting-for-host state
        expect(guest1Root.querySelector("#results-auto-advance-label")?.textContent).toBe(
          "ממתינים למארח שיעבור לסיבוב הבא...",
        );
        expect(
          guest1Root.querySelector<HTMLElement>("#results-auto-advance-bar")?.parentElement?.hidden,
        ).toBe(true);
      } finally {
        disposeHost();
        disposeGuest1();
        disposeGuest2();
      }
    });

    it("clears results.pausedForKick on kick cancel and confirm when >=2 players remain, while preserving prior pause reasons", async () => {
      const hostRoot = document.createElement("div");
      const guestRoot = document.createElement("div");
      document.body.replaceChildren(hostRoot, guestRoot);

      const disposeHost = mountNamesisApp(hostRoot);
      const disposeGuest = mountNamesisApp(guestRoot);

      try {
        hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.advanceTimersByTimeAsync(100);

        const roomCode = hostRoot.textContent?.match(/\b([A-HJ-NP-Z2-9]{5})\b/)?.[1] ?? "";
        expect(roomCode).toMatch(/^[A-HJ-NP-Z2-9]{5}$/);

        // Add 2 bots + 1 human guest (3 active players total -> 2 remain after kicking guest)
        hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
        hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
        await vi.advanceTimersByTimeAsync(50);

        const joinCodeInput = guestRoot.querySelector<HTMLInputElement>("#inp-room")!;
        const joinNickInput = guestRoot.querySelector<HTMLInputElement>("#inp-nick")!;
        joinCodeInput.value = roomCode;
        joinCodeInput.dispatchEvent(new Event("input", { bubbles: true }));
        joinNickInput.value = "נועה";
        joinNickInput.dispatchEvent(new Event("input", { bubbles: true }));
        guestRoot.querySelector<HTMLButtonElement>("#btn-join-room")!.click();
        await vi.advanceTimersByTimeAsync(200);

        hostRoot.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
        await vi.advanceTimersByTimeAsync(3500);

        const guessInput = guestRoot.querySelector<HTMLInputElement>("#inp-guess")!;
        guessInput.value = "אדר";
        guessInput.dispatchEvent(new Event("input", { bubbles: true }));
        guestRoot.querySelector<HTMLButtonElement>("#btn-submit-guess")!.click();

        for (let i = 0; i < 40; i += 1) {
          if (hostRoot.querySelector("h1")?.textContent?.includes("חשיפת הנדירות")) break;
          await vi.advanceTimersByTimeAsync(100);
        }
        expect(hostRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");

        hostRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        await vi.advanceTimersByTimeAsync(50);

        const findNoaRow = (): HTMLLIElement =>
          Array.from(hostRoot.querySelectorAll<HTMLLIElement>("[data-leaderboard-player-id]")).find(
            (li) => li.textContent?.includes("נועה"),
          )!;

        // 1. Insights smart-pause before arming kick must be preserved when kick is canceled
        const inspectBtn = hostRoot.querySelector<HTMLButtonElement>(
          'button[data-result-inspect-btn="true"]',
        );
        if (inspectBtn) {
          inspectBtn.click();
          await vi.advanceTimersByTimeAsync(50);
          expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
            "הטיימר הושהה אוטומטית בצפייה בנתוני שם",
          );

          findNoaRow().querySelector<HTMLButtonElement>('button[data-kick-btn="true"]')!.click();
          await vi.advanceTimersByTimeAsync(50);
          expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
            "הטיימר הושהה אוטומטית בצפייה בנתוני שם",
          );

          hostRoot.querySelector<HTMLButtonElement>("button[data-cancel-kick-player-id]")!.click();
          await vi.advanceTimersByTimeAsync(50);
          expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
            "הטיימר הושהה אוטומטית בצפייה בנתוני שם",
          );

          // Resume so we can test kick smart-pause cleanly
          hostRoot.querySelector<HTMLButtonElement>("#btn-results-pause-auto-advance")!.click();
          await vi.advanceTimersByTimeAsync(50);
        }

        // 2. Arm kick while running -> sets pausedForKick; canceling clears it to pausedManual
        findNoaRow().querySelector<HTMLButtonElement>('button[data-kick-btn="true"]')!.click();
        await vi.advanceTimersByTimeAsync(50);
        expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
          "הטיימר הושהה אוטומטית בזמן אישור הסרת שחקן",
        );

        hostRoot.querySelector<HTMLButtonElement>("button[data-cancel-kick-player-id]")!.click();
        await vi.advanceTimersByTimeAsync(50);
        expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
          "המעבר האוטומטי מושהה — לחצו המשך או עברו עכשיו",
        );

        // Resume, re-arm kick, and confirm kick with 2 bots remaining -> clears pausedForKick
        hostRoot.querySelector<HTMLButtonElement>("#btn-results-pause-auto-advance")!.click();
        await vi.advanceTimersByTimeAsync(50);
        findNoaRow().querySelector<HTMLButtonElement>('button[data-kick-btn="true"]')!.click();
        await vi.advanceTimersByTimeAsync(50);
        expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
          "הטיימר הושהה אוטומטית בזמן אישור הסרת שחקן",
        );

        hostRoot.querySelector<HTMLButtonElement>("button[data-confirm-kick-player-id]")!.click();
        await vi.advanceTimersByTimeAsync(50);
        expect(
          hostRoot.querySelector<HTMLButtonElement>("#btn-results-pause-auto-advance")?.hidden,
        ).toBe(false);
        expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
          "המעבר האוטומטי מושהה — לחצו המשך או עברו עכשיו",
        );
      } finally {
        disposeHost();
        disposeGuest();
      }
    });

    it("keeps final-round podium auto-advance available when kicking down to 1 active player", async () => {
      const hostRoot = document.createElement("div");
      const guestRoot = document.createElement("div");
      document.body.replaceChildren(hostRoot, guestRoot);

      const disposeHost = mountNamesisApp(hostRoot);
      const disposeGuest = mountNamesisApp(guestRoot);

      try {
        hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.advanceTimersByTimeAsync(100);

        const roomCode = hostRoot.textContent?.match(/\b([A-HJ-NP-Z2-9]{5})\b/)?.[1] ?? "";
        expect(roomCode).toMatch(/^[A-HJ-NP-Z2-9]{5}$/);

        // Select 3 rounds in Lobby
        hostRoot.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
        await vi.advanceTimersByTimeAsync(50);

        // 1 bot + 1 human guest (2 active players)
        hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
        await vi.advanceTimersByTimeAsync(50);

        const joinCodeInput = guestRoot.querySelector<HTMLInputElement>("#inp-room")!;
        const joinNickInput = guestRoot.querySelector<HTMLInputElement>("#inp-nick")!;
        joinCodeInput.value = roomCode;
        joinCodeInput.dispatchEvent(new Event("input", { bubbles: true }));
        joinNickInput.value = "נועה";
        joinNickInput.dispatchEvent(new Event("input", { bubbles: true }));
        guestRoot.querySelector<HTMLButtonElement>("#btn-join-room")!.click();
        await vi.advanceTimersByTimeAsync(200);

        hostRoot.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

        // Advance through rounds 1, 2, and 3 to reach final-round Results
        for (let round = 1; round <= 3; round += 1) {
          for (let i = 0; i < 400; i += 1) {
            if (hostRoot.querySelector("h1")?.textContent?.includes("חשיפת הנדירות")) break;
            await vi.advanceTimersByTimeAsync(100);
          }
          expect(hostRoot.querySelector("h1")?.textContent).toContain("חשיפת הנדירות");
          hostRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
          await vi.advanceTimersByTimeAsync(50);
          if (round < 3) {
            hostRoot.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
            await vi.advanceTimersByTimeAsync(50);
          }
        }

        // Now on Round 3 of 3 Results with auto-advance active
        expect(hostRoot.textContent).toContain("תוצאות סיבוב 3 מתוך 3");
        expect(hostRoot.querySelector("#results-auto-advance-label")?.textContent).toContain(
          "לפודיום המנצחים בעוד 15 שנ׳",
        );

        // Arm and confirm kick on נועה -> 1 active player (bot) remains on final round
        const noaRow = Array.from(
          hostRoot.querySelectorAll<HTMLLIElement>("[data-leaderboard-player-id]"),
        ).find((li) => li.textContent?.includes("נועה"))!;
        noaRow.querySelector<HTMLButtonElement>('button[data-kick-btn="true"]')!.click();
        await vi.advanceTimersByTimeAsync(50);
        expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
          "הטיימר הושהה אוטומטית בזמן אישור הסרת שחקן",
        );

        hostRoot.querySelector<HTMLButtonElement>("button[data-confirm-kick-player-id]")!.click();
        await vi.advanceTimersByTimeAsync(50);

        // Final-round podium auto-advance remains eligible, dock stays visible, caption cleared
        expect(
          hostRoot.querySelector<HTMLButtonElement>("#btn-results-pause-auto-advance")?.hidden,
        ).toBe(false);
        expect(hostRoot.querySelector<HTMLButtonElement>("#btn-next-round")?.disabled).toBe(false);
        expect(hostRoot.querySelector("#results-auto-advance-caption")?.textContent).toBe(
          "המעבר האוטומטי מושהה — לחצו המשך או עברו עכשיו",
        );
      } finally {
        disposeHost();
        disposeGuest();
      }
    });

    it.each([
      {
        locale: "he" as const,
        expectedPauseText: "השהה",
        expectedResumeText: "המשך",
        expectedPausedSr: "המעבר האוטומטי הושהה",
        expectedResumedSr: "המעבר האוטומטי חודש",
      },
      {
        locale: "en" as const,
        expectedPauseText: "Pause",
        expectedResumeText: "Resume",
        expectedPausedSr: "Auto-advance paused",
        expectedResumedSr: "Auto-advance resumed",
      },
    ])(
      "omits aria-pressed on #btn-results-pause-auto-advance and announces pause/resume politely in $locale",
      async ({
        locale,
        expectedPauseText,
        expectedResumeText,
        expectedPausedSr,
        expectedResumedSr,
      }) => {
        await setLocale(locale, { includeDeferred: true });

        const hostRoot = document.createElement("div");
        document.body.replaceChildren(hostRoot);
        const disposeHost = mountNamesisApp(hostRoot);

        const getPoliteText = (): string => {
          const announcer = getActiveAnnouncerElement();
          if (!announcer) return "";
          return Array.from(
            announcer.querySelectorAll<HTMLElement>('[data-namesis-live-region="polite"]'),
          )
            .map((slot) => slot.textContent?.trim() ?? "")
            .filter(Boolean)
            .join(" ");
        };

        try {
          hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
          await vi.advanceTimersByTimeAsync(100);
          hostRoot.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();
          hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();

          // Ensure 15s results auto-advance is enabled
          const radio15 = hostRoot.querySelector<HTMLInputElement>(
            'input[name="lobby-results-auto-advance"][value="15"]',
          );
          if (radio15 && !radio15.checked) {
            radio15.checked = true;
            radio15.dispatchEvent(new Event("change", { bubbles: true }));
          }

          hostRoot.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
          await vi.advanceTimersByTimeAsync(3200);

          // Finish round early to reach Results screen
          hostRoot.querySelector<HTMLButtonElement>("#btn-finish-round-early")!.click();
          hostRoot.querySelector<HTMLButtonElement>("#btn-confirm-finish-round-early")?.click();
          await vi.advanceTimersByTimeAsync(500);

          hostRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
          await vi.advanceTimersByTimeAsync(100);

          const pauseBtn = hostRoot.querySelector<HTMLButtonElement>(
            "#btn-results-pause-auto-advance",
          )!;
          const pauseBtnLabel = (): string | undefined =>
            Array.from(pauseBtn.querySelectorAll("span")).at(-1)?.textContent?.trim();
          expect(pauseBtn).not.toBeNull();
          expect(pauseBtn.hidden).toBe(false);
          expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
          expect(pauseBtnLabel()).toBe(expectedPauseText);

          // Pause -> stays without aria-pressed, flips label to Resume, announces politely
          pauseBtn.click();
          await vi.advanceTimersByTimeAsync(50);
          expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
          expect(pauseBtnLabel()).toBe(expectedResumeText);
          expect(getPoliteText()).toContain(expectedPausedSr);

          // Resume -> stays without aria-pressed, flips label back to Pause, announces politely
          pauseBtn.click();
          await vi.advanceTimersByTimeAsync(50);
          expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
          expect(pauseBtnLabel()).toBe(expectedPauseText);
          expect(getPoliteText()).toContain(expectedResumedSr);
        } finally {
          disposeHost();
          resetI18nForTests();
        }
      },
    );

    it("announces host auto-advance pause (manual, insights, kick), resume, and repeated +10s extensions via polite announcer in Hebrew and English while keeping 1-second ticks silent", async () => {
      for (const locale of ["he", "en"] as const) {
        localStorage.clear();
        MockBroadcastChannel.reset();
        await setLocale(locale, { persist: false });

        const guestRoot = document.createElement("div");
        const hostRoot = document.createElement("div");
        document.body.replaceChildren(guestRoot, hostRoot);
        const disposeGuest = mountNamesisApp(guestRoot);
        const disposeHost = mountNamesisApp(hostRoot);

        const getPoliteSlots = (): [string, string] => {
          const announcer = hostRoot.querySelector<HTMLElement>(
            '[data-namesis-announcer-scope="root"]',
          )!;
          const slots = announcer.querySelectorAll<HTMLElement>(
            '[data-namesis-live-region="polite"]',
          );
          return [slots[0]?.textContent ?? "", slots[1]?.textContent ?? ""];
        };

        try {
          hostRoot.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
          await vi.advanceTimersByTimeAsync(100);

          const roomCode =
            hostRoot.querySelector('#btn-room-invite span[dir="ltr"]')?.textContent?.trim() ?? "";
          hostRoot.querySelector<HTMLButtonElement>("#btn-add-bot")!.click();
          await vi.advanceTimersByTimeAsync(50);

          const joinCodeInput = guestRoot.querySelector<HTMLInputElement>("#inp-room")!;
          const joinNickInput = guestRoot.querySelector<HTMLInputElement>("#inp-nick")!;
          joinCodeInput.value = roomCode;
          joinCodeInput.dispatchEvent(new Event("input", { bubbles: true }));
          joinNickInput.value = "נועה";
          joinNickInput.dispatchEvent(new Event("input", { bubbles: true }));
          guestRoot.querySelector<HTMLButtonElement>("#btn-join-room")!.click();
          await vi.advanceTimersByTimeAsync(200);

          hostRoot.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

          for (let i = 0; i < 400; i += 1) {
            if (hostRoot.querySelector("#btn-skip-reveal")) break;
            await vi.advanceTimersByTimeAsync(100);
          }
          hostRoot.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
          await vi.advanceTimersByTimeAsync(50);

          const pauseBtn = hostRoot.querySelector<HTMLButtonElement>(
            "#btn-results-pause-auto-advance",
          )!;
          const extendBtn = hostRoot.querySelector<HTMLButtonElement>(
            "#btn-results-extend-auto-advance",
          )!;
          expect(pauseBtn).not.toBeNull();
          expect(extendBtn).not.toBeNull();

          // Routine 1-second countdown ticks must NOT emit announcements
          const slotsBeforeTicks = getPoliteSlots();
          await vi.advanceTimersByTimeAsync(2000);
          expect(getPoliteSlots()).toEqual(slotsBeforeTicks);

          // Manual pause announces localized paused state
          pauseBtn.click();
          const pausedSlots = getPoliteSlots();
          expect(pausedSlots.join("")).toContain(
            locale === "he" ? "המעבר האוטומטי הושהה" : "Auto-advance paused",
          );

          // Resume announces localized resumed state
          pauseBtn.click();
          const resumedSlots = getPoliteSlots();
          expect(resumedSlots.join("")).toContain(
            locale === "he" ? "המעבר האוטומטי חודש" : "Auto-advance resumed",
          );

          // Repeated +10s clicks each announce and alternate slots
          extendBtn.click();
          const extend1Slots = getPoliteSlots();
          expect(extend1Slots.join("")).toContain(
            locale === "he" ? "נוספו 10 שניות למעבר האוטומטי" : "Added 10 seconds to auto-advance",
          );

          extendBtn.click();
          const extend2Slots = getPoliteSlots();
          expect(extend2Slots.join("")).toContain(
            locale === "he" ? "נוספו 10 שניות למעבר האוטומטי" : "Added 10 seconds to auto-advance",
          );
          expect(extend2Slots).not.toEqual(extend1Slots);

          // Smart-pause on human kick confirmation announces kick pause reason
          const noaRow = Array.from(
            hostRoot.querySelectorAll<HTMLLIElement>("[data-leaderboard-player-id]"),
          ).find((li) => li.textContent?.includes("נועה"))!;
          const kickBtn = noaRow.querySelector<HTMLButtonElement>('button[data-kick-btn="true"]')!;
          kickBtn.click();
          expect(getPoliteSlots().join("")).toBe(
            locale === "he"
              ? "הטיימר הושהה אוטומטית בזמן אישור הסרת שחקן"
              : "Auto-advance paused while confirming player removal",
          );

          // Resume, then smart-pause on name insights click
          pauseBtn.click();
          const insightBtn = hostRoot.querySelector<HTMLButtonElement>(
            'button[data-insight-name], button[data-winner-insight-trigger="true"]',
          );
          if (insightBtn) {
            insightBtn.click();
            expect(getPoliteSlots().join("")).toBe(
              locale === "he"
                ? "הטיימר הושהה אוטומטית בצפייה בנתוני שם"
                : "Auto-advance paused while viewing name stats",
            );
          }
        } finally {
          disposeHost();
          disposeGuest();
          resetI18nForTests();
        }
      }
    });

    it("announces synced non-host results auto-advance pause and resume transitions via polite announcer without announcing initial render or 1-second ticks", async () => {
      const unmountAnnouncer = mountAnnouncerScope(root, "root");
      const getPoliteSlots = (): [string, string] => {
        const announcer = getActiveAnnouncerElement()!;
        const slots = announcer.querySelectorAll<HTMLElement>(
          '[data-namesis-live-region="polite"]',
        );
        return [slots[0]?.textContent ?? "", slots[1]?.textContent ?? ""];
      };

      try {
        for (const locale of ["he", "en"] as const) {
          await setLocale(locale, { persist: false });

          const room = makeResultsRoom({
            roundRemainingMs: 15_000,
            roundTotalDurationMs: 15_000,
            roundEndsAt: Date.now() + 15_000,
            isPaused: false,
          });
          const view = createResultsScreen(
            room,
            "player",
            "p1",
            new Map(),
            { onNextRound: vi.fn(), onPlayCue: vi.fn() },
            { locale, skipReveal: true },
          );
          root.appendChild(view.element);

          // Initial synced render and routine 1-second ticks must stay silent
          const slotsAfterMount = getPoliteSlots();
          view.updateAutoAdvanceTimer(14_000, 15_000);
          view.updateAutoAdvanceTimer(13_000, 15_000);
          expect(getPoliteSlots()).toEqual(slotsAfterMount);

          // Host pauses -> non-host announces host pause once
          const pausedRoom: RoomState = {
            ...room,
            isPaused: true,
            roundRemainingMs: 13_000,
            roundEndsAt: null,
          };
          view.patch(pausedRoom);
          const pausedSlots = getPoliteSlots();
          expect(pausedSlots.join("")).toBe(
            locale === "he"
              ? "המארח השהה את המעבר האוטומטי (13 שנ׳ נותרו)"
              : "Host paused auto-advance (13s remaining)",
          );

          // Unchanged paused patch must not re-announce
          view.patch(pausedRoom);
          expect(getPoliteSlots()).toEqual(pausedSlots);

          // Host resumes -> non-host announces host resume once
          const resumedRoom: RoomState = {
            ...room,
            isPaused: false,
            roundRemainingMs: 13_000,
            roundEndsAt: Date.now() + 13_000,
          };
          view.patch(resumedRoom);
          const resumedSlots = getPoliteSlots();
          expect(resumedSlots.join("")).toBe(
            locale === "he"
              ? "המארח חידש את המעבר האוטומטי (13 שנ׳ נותרו)"
              : "Host resumed auto-advance (13s remaining)",
          );

          // Subsequent 1-second ticks remain silent
          view.updateAutoAdvanceTimer(12_000, 15_000);
          expect(getPoliteSlots()).toEqual(resumedSlots);

          view.dispose();
          view.element.remove();
        }
      } finally {
        unmountAnnouncer();
        resetI18nForTests();
      }
    });
  });
});
