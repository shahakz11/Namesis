import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAllActiveConstraintIds } from "@/engine/constraints";
import { createRoomState } from "@/engine/room";
import { saveHostSession } from "@/network/matchRecorder";
import {
  AVATAR_COLORS,
  AVATAR_EMOJIS,
  type Player,
  type RoomState,
  type RoundResult,
} from "@/types";
import { installUiTestLifecycle, makePlayer } from "../../tests/helpers/uiTestHarness";
import { mountNamesisApp } from "./app";
import {
  createKickConfirmationController,
  KICK_CONFIRM_TIMEOUT_MS,
} from "./components/kickPlayerButton";
import { stopConfetti, triggerConfetti } from "./dom";
import { createInputScreen } from "./screens/input";
import { createLobbyScreen } from "./screens/lobby";
import { createPodiumScreen } from "./screens/podium";
import { createResultsScreen } from "./screens/results";
import { createToastController } from "./shell/toastController";

vi.mock("../data/nameInsights", async () => {
  const { createNameInsightsMockModule } = await import("../../tests/helpers/uiTestHarness");
  return createNameInsightsMockModule();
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

describe("room sync DOM memoization & layout read guards", () => {
  const buildPlayer = (index: number): Player => ({
    id: `p_${String(index).padStart(2, "0")}`,
    nickname: `שחקן ${index}`,
    isHost: index === 1,
    isBot: index > 1 && index % 2 === 0,
    avatarEmoji: AVATAR_EMOJIS[index % AVATAR_EMOJIS.length],
    avatarColor: AVATAR_COLORS[index % AVATAR_COLORS.length],
    connected: true,
    score: (25 - index) * 25,
    streak: index % 3,
    bestRarityCount: index * 10,
    firstPlaceCount: index === 1 ? 2 : 0,
    validRounds: 1,
    joinedMidRound: false,
  });

  const buildManyPlayerRoom = (count: number, phase: RoomState["phase"]): RoomState => {
    const room = createRoomState("MEMO1", {
      roundsCount: 5,
      roundDurationSec: 30,
      constraintMode: "classic",
      hostPlays: true,
    });
    room.phase = phase;
    room.round = 1;
    room.roundTotalDurationMs = 30_000;
    room.players = {};
    for (let i = 1; i <= count; i++) {
      const player = buildPlayer(i);
      room.players[player.id] = player;
    }
    if (phase === "results" || phase === "podium") {
      room.roundResults[1] = Object.values(room.players).map(
        (p, idx): RoundResult => ({
          playerId: p.id,
          nickname: p.nickname,
          submittedName: "עתליה",
          canonicalName: "עתליה",
          status: "valid",
          count: 100 + idx * 10,
          rank: idx + 1,
          basePoints: Math.max(25, 100 - idx * 10),
          points: Math.max(25, 100 - idx * 10),
          rarityBonus: 0,
          rarityPct: Math.max(10, 95 - idx * 3),
          rarityTier: "very_rare",
          source: "local_db",
        }),
      );
    }
    return room;
  };

  afterEach(() => {
    document.body.innerHTML = "";
    document.documentElement.style.removeProperty("--namesis-sticky-bar-offset");
    vi.restoreAllMocks();
  });

  it("Host Lobby skips getBoundingClientRect and identical CSS writes on unchanged patches (without ResizeObserver) and updates on canStart changes", () => {
    const origRO = globalThis.ResizeObserver;
    // Ensure ResizeObserver is absent to test jsdom fallback path
    Reflect.deleteProperty(globalThis, "ResizeObserver");

    try {
      const root = document.createElement("div");
      document.body.appendChild(root);

      const room = buildManyPlayerRoom(1, "lobby");
      const lobby = createLobbyScreen(
        room,
        "host",
        "p_01",
        "ready",
        "https://namesis.app/",
        "מארח",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
        },
      );
      root.appendChild(lobby.element);

      const stickyBar = root.querySelector<HTMLElement>("#lobby-start-bar");
      expect(stickyBar).not.toBeNull();

      let mockedHeight = 110;
      const rectSpy = vi.spyOn(stickyBar!, "getBoundingClientRect").mockImplementation(
        () =>
          ({
            height: mockedHeight,
            width: 800,
            top: 0,
            left: 0,
            right: 800,
            bottom: mockedHeight,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          }) as DOMRect,
      );
      const setPropertySpy = vi.spyOn(document.documentElement.style, "setProperty");

      // 20 unchanged host lobby patches -> 0 layout reads and 0 CSS writes
      for (let i = 0; i < 20; i++) {
        lobby.patch(structuredClone(room), "ready");
      }
      expect(rectSpy).toHaveBeenCalledTimes(0);
      expect(setPropertySpy).toHaveBeenCalledTimes(0);

      // Toggling canStart from false -> true triggers exactly 1 layout read and 1 CSS write
      const twoPlayerRoom = buildManyPlayerRoom(2, "lobby");
      mockedHeight = 84;
      lobby.patch(twoPlayerRoom, "ready");
      expect(rectSpy).toHaveBeenCalledTimes(1);
      expect(setPropertySpy).toHaveBeenCalledTimes(1);
      expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe(
        "100px",
      );

      // Toggling canStart back to false with unchanged bar height reads once but skips redundant CSS write
      lobby.patch(structuredClone(room), "ready");
      expect(rectSpy).toHaveBeenCalledTimes(2);
      expect(setPropertySpy).toHaveBeenCalledTimes(1);

      lobby.dispose();
    } finally {
      if (origRO !== undefined) {
        globalThis.ResizeObserver = origRO;
      }
    }
  });

  it("Host Lobby skips syncScrollPaddingBottom in patch() when ResizeObserver is active and deduplicates observer CSS writes", () => {
    const origRO = globalThis.ResizeObserver;
    const observerCallbacks: ResizeObserverCallback[] = [];
    const observeSpy = vi.fn();
    const disconnectSpy = vi.fn();

    class MockResizeObserver implements ResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerCallbacks.push(cb);
      }
      observe = observeSpy;
      unobserve = vi.fn();
      disconnect = disconnectSpy;
    }

    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    try {
      const root = document.createElement("div");
      document.body.appendChild(root);

      const room = buildManyPlayerRoom(1, "lobby");
      const lobby = createLobbyScreen(
        room,
        "host",
        "p_01",
        "ready",
        "https://namesis.app/",
        "מארח",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
        },
      );
      root.appendChild(lobby.element);

      const stickyBar = root.querySelector<HTMLElement>("#lobby-start-bar")!;
      expect(observeSpy).toHaveBeenCalledWith(stickyBar);

      let mockedHeight = 96;
      const rectSpy = vi.spyOn(stickyBar, "getBoundingClientRect").mockImplementation(
        () =>
          ({
            height: mockedHeight,
            width: 800,
            top: 0,
            left: 0,
            right: 800,
            bottom: mockedHeight,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          }) as DOMRect,
      );
      const setPropertySpy = vi.spyOn(document.documentElement.style, "setProperty");

      // Both unchanged and canStart-toggling patches skip synchronous layout reads when ResizeObserver is active
      for (let i = 0; i < 10; i++) {
        lobby.patch(structuredClone(room), "ready");
      }
      lobby.patch(buildManyPlayerRoom(2, "lobby"), "ready");
      expect(rectSpy).toHaveBeenCalledTimes(0);
      expect(setPropertySpy).toHaveBeenCalledTimes(0);

      // ResizeObserver callback writes once and skips duplicate identical values
      const triggerResize = (): void => {
        for (const cb of observerCallbacks) {
          cb([], {} as ResizeObserver);
        }
      };
      triggerResize();
      expect(setPropertySpy).toHaveBeenCalledTimes(1);
      expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe(
        "112px",
      );

      triggerResize();
      expect(setPropertySpy).toHaveBeenCalledTimes(1);

      mockedHeight = 120;
      triggerResize();
      expect(setPropertySpy).toHaveBeenCalledTimes(2);
      expect(document.documentElement.style.getPropertyValue("--namesis-sticky-bar-offset")).toBe(
        "136px",
      );

      lobby.dispose();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (origRO !== undefined) {
        globalThis.ResizeObserver = origRO;
      } else {
        Reflect.deleteProperty(globalThis, "ResizeObserver");
      }
    }
  });

  it("Guest Lobby preserves playerSettingsSummary DOM nodes on unchanged patches and updates immediately when settings change", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);

    const room = buildManyPlayerRoom(3, "lobby");
    const lobby = createLobbyScreen(
      room,
      "player",
      "p_02",
      "ready",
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
    );
    root.appendChild(lobby.element);

    const initialBadge = root.querySelector<HTMLElement>("#guest-mode-badge");
    expect(initialBadge).not.toBeNull();
    const summaryContainer = initialBadge!.parentElement!;
    const initialChildren = Array.from(summaryContainer.children);

    // Unchanged settings patches (even with player list mutations) preserve exact DOM nodes
    for (let i = 0; i < 5; i++) {
      const next = structuredClone(room);
      next.players[`p_extra_${i}`] = buildPlayer(10 + i);
      lobby.patch(next, "ready");
    }
    expect(Array.from(summaryContainer.children)).toEqual(initialChildren);
    expect(root.querySelector("#guest-mode-badge")).toBe(initialBadge);

    // Changing roundsCount updates immediately
    const updatedRounds = structuredClone(room);
    updatedRounds.settings.roundsCount = 7;
    lobby.patch(updatedRounds, "ready");
    expect(summaryContainer.textContent).toContain("7 סיבובים");
    expect(root.querySelector("#guest-mode-badge")).not.toBe(initialBadge);

    // Switching to custom mode and changing customConstraintPool updates immediately
    const ilAllIds = getAllActiveConstraintIds("IL");
    const customRoom = structuredClone(updatedRounds);
    customRoom.settings.constraintMode = "custom";
    customRoom.settings.customConstraintPool = [...ilAllIds.slice(0, 2)];
    lobby.patch(customRoom, "ready");
    const customBadge = root.querySelector<HTMLElement>("#guest-mode-badge");
    expect(customBadge?.dataset.customRuleCount).toBe("2");

    // Identical custom pool patch preserves node
    lobby.patch(structuredClone(customRoom), "ready");
    expect(root.querySelector("#guest-mode-badge")).toBe(customBadge);

    // Adding a rule to custom pool updates immediately
    const customRoom2 = structuredClone(customRoom);
    customRoom2.settings.customConstraintPool = [...ilAllIds.slice(0, 3)];
    lobby.patch(customRoom2, "ready");
    expect(root.querySelector<HTMLElement>("#guest-mode-badge")?.dataset.customRuleCount).toBe("3");

    lobby.dispose();
  });

  it("Results renderLeaderboard preserves DOM nodes on unchanged patches and key-order shifts, and updates on player mutations", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);

    const room = buildManyPlayerRoom(24, "results");
    const resultsView = createResultsScreen(room, "host", "p_01", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(resultsView.element);

    const leaderboardOl = root.querySelector<HTMLOListElement>("#leaderboard-card ol")!;
    const initialRows = Array.from(leaderboardOl.children);
    expect(initialRows.length).toBe(24);

    // Unchanged patch + reversed JSON key order in room.players -> 0 torn-down DOM nodes
    const reorderedRoom = structuredClone(room);
    reorderedRoom.isLocked = true;
    reorderedRoom.players = Object.fromEntries(Object.entries(room.players).reverse());

    const replaceSpy = vi.spyOn(leaderboardOl, "replaceChildren");
    resultsView.patch(structuredClone(room));
    resultsView.patch(reorderedRoom);
    expect(replaceSpy).toHaveBeenCalledTimes(0);
    expect(Array.from(leaderboardOl.children)).toEqual(initialRows);

    // Avatar update triggers immediate rebuild
    const avatarUpdated = structuredClone(room);
    const nextResultsEmoji = AVATAR_EMOJIS.find(
      (emoji) => emoji !== avatarUpdated.players["p_03"]!.avatarEmoji,
    )!;
    avatarUpdated.players["p_03"]!.avatarEmoji = nextResultsEmoji;
    resultsView.patch(avatarUpdated);
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(
      leaderboardOl.querySelector('[data-leaderboard-player-id="p_03"]')?.textContent,
    ).toContain(nextResultsEmoji);

    // Player kick triggers immediate rebuild
    const kickedRoom = structuredClone(avatarUpdated);
    delete kickedRoom.players["p_03"];
    resultsView.patch(kickedRoom);
    expect(replaceSpy).toHaveBeenCalledTimes(2);
    expect(leaderboardOl.children.length).toBe(23);
    expect(leaderboardOl.querySelector('[data-leaderboard-player-id="p_03"]')).toBeNull();

    resultsView.dispose();
  });

  it("Podium renderStandings preserves DOM nodes on unchanged patches and key-order shifts, and updates on player mutations", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);

    const room = buildManyPlayerRoom(24, "podium");
    const podiumView = createPodiumScreen(room, "host", "p_01", "https://namesis.app/?room=MEMO1", {
      onPlayAgain: vi.fn(),
      onReturnHome: vi.fn(),
      onNotify: vi.fn(),
      onPlayCue: vi.fn(),
      onKickPlayer: vi.fn(),
    });
    root.appendChild(podiumView.element);

    const standingsOl = root.querySelector<HTMLOListElement>("#podium-standings-card ol")!;
    const initialRows = Array.from(standingsOl.children);
    expect(initialRows.length).toBe(24);

    const reorderedRoom = structuredClone(room);
    reorderedRoom.isLocked = true;
    reorderedRoom.players = Object.fromEntries(Object.entries(room.players).reverse());

    const replaceSpy = vi.spyOn(standingsOl, "replaceChildren");
    podiumView.patch(structuredClone(room));
    podiumView.patch(reorderedRoom);
    expect(replaceSpy).toHaveBeenCalledTimes(0);
    expect(Array.from(standingsOl.children)).toEqual(initialRows);

    // Avatar update triggers immediate rebuild
    const avatarUpdated = structuredClone(room);
    const nextPodiumEmoji = AVATAR_EMOJIS.find(
      (emoji) => emoji !== avatarUpdated.players["p_05"]!.avatarEmoji,
    )!;
    avatarUpdated.players["p_05"]!.avatarEmoji = nextPodiumEmoji;
    podiumView.patch(avatarUpdated);
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(
      standingsOl.querySelector('[data-podium-standing-player-id="p_05"]')?.textContent,
    ).toContain(nextPodiumEmoji);

    // Player kick triggers immediate rebuild
    const kickedRoom = structuredClone(avatarUpdated);
    delete kickedRoom.players["p_04"];
    podiumView.patch(kickedRoom);
    expect(replaceSpy).toHaveBeenCalledTimes(2);
    expect(standingsOl.children.length).toBe(23);
    expect(standingsOl.querySelector('[data-podium-standing-player-id="p_04"]')).toBeNull();

    podiumView.dispose?.();
  });

  it("Input pauseToggleBtn preserves SVG/span children across 24 submissions and updates on pause/finalizing changes", () => {
    const root = document.createElement("div");
    document.body.appendChild(root);

    const room = buildManyPlayerRoom(24, "input");
    const inputView = createInputScreen(room, "host", "p_01", {
      onSubmitGuess: vi.fn(),
      onFinishRoundEarly: vi.fn(),
      onKickPlayer: vi.fn(),
      onTogglePause: vi.fn(),
    });
    root.appendChild(inputView.element);

    const pauseBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-pause")!;
    const initialChildren = Array.from(pauseBtn.children);
    expect(initialChildren.length).toBe(3);
    const replaceSpy = vi.spyOn(pauseBtn, "replaceChildren");

    // 24 incremental player submissions -> 0 pauseToggleBtn rebuilds
    const workingRoom = structuredClone(room);
    for (let i = 1; i <= 24; i++) {
      workingRoom.submittedPlayerIds = [
        ...workingRoom.submittedPlayerIds,
        `p_${String(i).padStart(2, "0")}`,
      ];
      inputView.patchRoom(structuredClone(workingRoom));
    }
    expect(replaceSpy).toHaveBeenCalledTimes(0);
    expect(Array.from(pauseBtn.children)).toEqual(initialChildren);
    expect(pauseBtn.disabled).toBe(false);

    // Finalizing disables the button without rebuilding its children
    const finalizingRoom = structuredClone(workingRoom);
    finalizingRoom.isFinalizingRound = true;
    inputView.patchRoom(finalizingRoom);
    expect(pauseBtn.disabled).toBe(true);
    expect(replaceSpy).toHaveBeenCalledTimes(0);

    // Toggling isPaused updates action label and children immediately without setting aria-pressed
    const pausedRoom = structuredClone(workingRoom);
    pausedRoom.isPaused = true;
    inputView.patchRoom(pausedRoom);
    expect(pauseBtn.disabled).toBe(false);
    expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
    expect(pauseBtn.textContent).toContain("המשך סיבוב");
    expect(replaceSpy).toHaveBeenCalledTimes(1);

    // Unchanged paused patch preserves children
    const pausedChildren = Array.from(pauseBtn.children);
    inputView.patchRoom(structuredClone(pausedRoom));
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(Array.from(pauseBtn.children)).toEqual(pausedChildren);

    // Resuming updates back to pause icon & label without setting aria-pressed
    const resumedRoom = structuredClone(workingRoom);
    resumedRoom.isPaused = false;
    inputView.patchRoom(resumedRoom);
    expect(pauseBtn.getAttribute("aria-pressed")).toBeNull();
    expect(pauseBtn.textContent).toContain("השהה סיבוב");
    expect(replaceSpy).toHaveBeenCalledTimes(2);

    inputView.dispose?.();
  });

  it("App headerLockBtn populates on first visible render, preserves children on unrelated syncs, and updates on lock toggle", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);

    const dispose = mountNamesisApp(root);
    try {
      // Open a multiplayer host room from Home
      const hostBtn = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("יצירת משחק חדש"),
      );
      expect(hostBtn).toBeDefined();
      hostBtn!.click();

      // Wait for async lobby screen chunk to mount
      await vi.waitFor(() => {
        expect(root.querySelector("#btn-start-game")).not.toBeNull();
      });

      const lockBtn = root.querySelector<HTMLButtonElement>("#btn-header-room-lock")!;
      // Hidden during lobby phase (inline #btn-lobby-room-lock is used instead)
      expect(lockBtn.hidden).toBe(true);

      // Add bots and start match -> headerLockBtn becomes visible and populates on first visible render
      const addBotBtn = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("הוסף בוט"),
      );
      expect(addBotBtn).toBeDefined();
      addBotBtn!.click();
      addBotBtn!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

      expect(lockBtn.hidden).toBe(false);
      expect(lockBtn.children.length).toBe(2);
      expect(lockBtn.dataset.roomLocked).toBe("false");
      expect(lockBtn.textContent).toContain("נעילת חדר");

      const initialChildren = Array.from(lockBtn.children);
      const replaceSpy = vi.spyOn(lockBtn, "replaceChildren");

      // Trigger unrelated room syncs (e.g., toggling mute or opening/closing help modal) -> 0 headerLockBtn rebuilds
      root.querySelector<HTMLButtonElement>("#btn-mute")?.click();
      root.querySelector<HTMLButtonElement>("#btn-how-to-play")?.click();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

      expect(replaceSpy).toHaveBeenCalledTimes(0);
      expect(Array.from(lockBtn.children)).toEqual(initialChildren);

      // Toggling lock updates aria-pressed immediately while keeping fixed label
      lockBtn.click();
      expect(replaceSpy).toHaveBeenCalledTimes(1);
      expect(lockBtn.dataset.roomLocked).toBe("true");
      expect(lockBtn.getAttribute("aria-pressed")).toBe("true");
      expect(lockBtn.textContent).toContain("נעילת חדר");

      // Another unrelated sync while locked -> still 0 extra rebuilds
      const lockedChildren = Array.from(lockBtn.children);
      root.querySelector<HTMLButtonElement>("#btn-mute")?.click();
      expect(replaceSpy).toHaveBeenCalledTimes(1);
      expect(Array.from(lockBtn.children)).toEqual(lockedChildren);

      // Unlocking updates aria-pressed immediately while keeping fixed label
      lockBtn.click();
      expect(replaceSpy).toHaveBeenCalledTimes(2);
      expect(lockBtn.dataset.roomLocked).toBe("false");
      expect(lockBtn.getAttribute("aria-pressed")).toBe("false");
      expect(lockBtn.textContent).toContain("נעילת חדר");
    } finally {
      dispose();
    }
  });
});

describe("Confetti and toast unmount cleanup", () => {
  beforeEach(() => {
    document.body.replaceChildren();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
    stopConfetti();
  });

  afterEach(() => {
    stopConfetti();
    vi.useRealTimers();
    document.body.replaceChildren();
    window.history.replaceState({}, "", "/");
    localStorage.clear();
    sessionStorage.clear();
  });

  it("stopConfetti() cancels pending 260ms podium bursts and calls confettiLauncher.reset()", async () => {
    vi.useFakeTimers();
    const confettiMod = await import("canvas-confetti");
    const confettiMock = vi.mocked(confettiMod.default);
    const resetMock = vi.mocked(confettiMod.default.reset);
    confettiMock.mockClear();
    resetMock.mockClear();

    triggerConfetti("podium");
    await Promise.resolve();
    await Promise.resolve();

    // Initial center burst fires immediately
    expect(confettiMock).toHaveBeenCalledTimes(1);

    // Stop confetti before the 260ms side bursts fire
    stopConfetti();
    expect(resetMock).toHaveBeenCalledTimes(1);

    // Advancing past 260ms must NOT fire the canceled side bursts
    vi.advanceTimersByTime(500);
    expect(confettiMock).toHaveBeenCalledTimes(1);
  });

  it("stopConfetti() invalidates in-flight loadConfetti() promises without blocking subsequent bursts", async () => {
    vi.resetModules();

    const freshDom = await import("./dom");
    const confettiMod = await import("canvas-confetti");
    const confettiMock = vi.mocked(confettiMod.default);
    confettiMock.mockClear();

    vi.useFakeTimers();

    // Start async loadConfetti() and cancel synchronously before it resolves
    freshDom.triggerConfetti("podium");
    freshDom.stopConfetti();

    await vi.advanceTimersByTimeAsync(500);

    // Stale async callback must be a safe no-op
    expect(confettiMock).toHaveBeenCalledTimes(0);

    // A subsequent triggerConfetti() after cancellation works normally
    freshDom.triggerConfetti("gem");
    await vi.advanceTimersByTimeAsync(0);
    expect(confettiMock).toHaveBeenCalledTimes(1);
    freshDom.stopConfetti();
  });

  it("createToastController dismissToast() clears active timers, resets classes, and hides popover", () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    const modalRoot = document.createElement("div");
    const controller = createToastController(root, modalRoot);
    root.append(controller.element, modalRoot);
    document.body.appendChild(root);

    const toastEl = root.querySelector<HTMLDivElement>("#toast-banner")!;
    const toastInner = toastEl.firstElementChild as HTMLDivElement;
    const showPopoverSpy = vi.fn();
    const hidePopoverSpy = vi.fn();
    toastEl.showPopover = showPopoverSpy;
    toastEl.hidePopover = hidePopoverSpy;

    controller.showToast("התראה לבדיקה", { durationMs: 3200 });
    expect(controller.element.hidden).toBe(false);
    expect(toastEl.classList.contains("opacity-100")).toBe(true);
    expect(toastInner.classList.contains("pointer-events-auto")).toBe(true);
    expect(toastInner.textContent).toBe("התראה לבדיקה");
    expect(showPopoverSpy).toHaveBeenCalledTimes(1);

    controller.dismissToast();
    expect(controller.element.hidden).toBe(true);
    expect(toastEl.classList.contains("opacity-0")).toBe(true);
    expect(toastEl.classList.contains("opacity-100")).toBe(false);
    expect(toastEl.classList.contains("translate-y-2")).toBe(true);
    expect(toastInner.classList.contains("pointer-events-none")).toBe(true);
    expect(toastInner.classList.contains("pointer-events-auto")).toBe(false);
    expect(toastInner.textContent).toBe("");
    expect(hidePopoverSpy).toHaveBeenCalledTimes(1);

    // Pending auto-dismiss timers were cleared
    vi.advanceTimersByTime(4000);
    expect(hidePopoverSpy).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it("createToastController persistAcrossNav survives a single unmount and auto-dismisses on timer", () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    const modalRoot = document.createElement("div");
    const controller = createToastController(root, modalRoot);
    root.append(controller.element, modalRoot);
    document.body.appendChild(root);

    const toastEl = root.querySelector<HTMLDivElement>("#toast-banner")!;
    const toastInner = toastEl.firstElementChild as HTMLDivElement;
    const showPopoverSpy = vi.fn();
    const hidePopoverSpy = vi.fn();
    toastEl.showPopover = showPopoverSpy;
    toastEl.hidePopover = hidePopoverSpy;

    // Default (persistAcrossNav: false) is dismissed on first unmount
    controller.showToast("הודעה רגילה");
    controller.handleScreenUnmount();
    expect(toastEl.classList.contains("opacity-0")).toBe(true);
    expect(controller.element.hidden).toBe(true);
    expect(hidePopoverSpy).toHaveBeenCalledTimes(1);

    // persistAcrossNav: true survives one unmount and auto-dismisses on its normal timer
    controller.showToast("הודעה חוצת ניווט", { persistAcrossNav: true, durationMs: 3000 });
    controller.handleScreenUnmount();
    expect(toastEl.classList.contains("opacity-100")).toBe(true);
    expect(controller.element.hidden).toBe(false);
    expect(toastInner.textContent).toBe("הודעה חוצת ניווט");
    expect(hidePopoverSpy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(3000);
    expect(toastEl.classList.contains("opacity-0")).toBe(true);
    vi.advanceTimersByTime(200);
    expect(controller.element.hidden).toBe(true);
    expect(hidePopoverSpy).toHaveBeenCalledTimes(2);

    // A second unmount before timer expiry dismisses the persistent toast
    controller.showToast("הודעה נוספת", { persistAcrossNav: true, durationMs: 3000 });
    controller.handleScreenUnmount();
    expect(toastEl.classList.contains("opacity-100")).toBe(true);
    controller.handleScreenUnmount();
    expect(toastEl.classList.contains("opacity-0")).toBe(true);
    expect(controller.element.hidden).toBe(true);
    controller.dispose();
  });

  it("keeps kick confirmation persistent by default across Lobby, Input, Results, and Podium while preserving optional timeoutMs", () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    document.body.appendChild(root);
    try {
      expect(KICK_CONFIRM_TIMEOUT_MS).toBe(0);

      // 1. Direct controller with explicit timeoutMs still supports opt-in timer
      const onStateChange = vi.fn();
      const customContainer = document.createElement("div");
      const customController = createKickConfirmationController({
        enabled: true,
        container: customContainer,
        getArmedRow: () => null,
        onStateChange,
        timeoutMs: 4_000,
      });
      customController.arm("p_1");
      expect(customController.isArmed("p_1")).toBe(true);
      vi.advanceTimersByTime(4_000);
      expect(customController.isArmed("p_1")).toBe(false);
      expect(onStateChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ reason: "timeout", previousPlayerId: "p_1" }),
      );
      customController.dispose();

      // 2. Input screen: armed confirmation persists past old 20s override
      const inputRoom = createRoomState("PER01", { hostPlays: true, roundDurationSec: 30 });
      inputRoom.phase = "input";
      inputRoom.round = 1;
      inputRoom.roundRemainingMs = 20_000;
      inputRoom.players["host_PER01"] = makePlayer({
        id: "host_PER01",
        nickname: "מארח",
        isHost: true,
        connected: true,
      });
      inputRoom.players["p_idle"] = makePlayer({
        id: "p_idle",
        nickname: "דנה",
        connected: true,
      });
      const inputView = createInputScreen(inputRoom, "host", "host_PER01", {
        onSubmitGuess: vi.fn(),
        onFinishRoundEarly: vi.fn(),
        onKickPlayer: vi.fn(),
      });
      root.replaceChildren(inputView.element);
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_idle"]')!.click();
      vi.advanceTimersByTime(60_000);
      expect(root.querySelector('[data-confirm-kick-player-id="p_idle"]')).not.toBeNull();
      inputView.dispose();

      // 3. Results screen: armed confirmation persists past old 6s timeout
      const resRoom = createRoomState("PER02", { hostPlays: true, roundsCount: 3 });
      resRoom.phase = "results";
      resRoom.round = 1;
      resRoom.roundResults[1] = [];
      resRoom.players["host_PER02"] = makePlayer({
        id: "host_PER02",
        nickname: "מארח",
        isHost: true,
        score: 100,
      });
      resRoom.players["p_dan"] = makePlayer({ id: "p_dan", nickname: "דניאל", score: 70 });
      const resView = createResultsScreen(resRoom, "host", "host_PER02", new Map(), {
        onNextRound: vi.fn(),
        onPlayCue: vi.fn(),
        onKickPlayer: vi.fn(),
      });
      root.replaceChildren(resView.element);
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_dan"]')!.click();
      vi.advanceTimersByTime(30_000);
      expect(root.querySelector('[data-confirm-kick-player-id="p_dan"]')).not.toBeNull();
      resView.dispose();

      // 4. Podium screen: armed confirmation persists past old 6s timeout
      resRoom.phase = "podium";
      const podView = createPodiumScreen(
        resRoom,
        "host",
        "host_PER02",
        "https://namesis.app/?room=PER02",
        {
          onPlayAgain: vi.fn(),
          onReturnHome: vi.fn(),
          onNotify: vi.fn(),
          onPlayCue: vi.fn(),
          onKickPlayer: vi.fn(),
        },
      );
      root.replaceChildren(podView.element);
      root.querySelector<HTMLButtonElement>('[data-kick-player-id="p_dan"]')!.click();
      vi.advanceTimersByTime(30_000);
      expect(root.querySelector('[data-confirm-kick-player-id="p_dan"]')).not.toBeNull();
      podView.dispose?.();
    } finally {
      root.remove();
      vi.useRealTimers();
    }
  });

  it("createToastController keeps actionable toasts persistent with an accessible close button while informational toasts auto-dismiss at 3200ms", () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    const main = document.createElement("main");
    const triggerBtn = document.createElement("button");
    triggerBtn.type = "button";
    triggerBtn.textContent = "כפתור ראשי";
    main.appendChild(triggerBtn);
    const modalRoot = document.createElement("div");
    const controller = createToastController(root, modalRoot);
    root.append(main, controller.element, modalRoot);
    document.body.appendChild(root);

    try {
      const toastEl = root.querySelector<HTMLDivElement>("#toast-banner")!;
      // jsdom does not load main.css (which sets .namesis-toast-popover { display: flex })
      toastEl.style.display = "flex";
      const showPopoverSpy = vi.fn();
      const hidePopoverSpy = vi.fn();
      toastEl.showPopover = showPopoverSpy;
      toastEl.hidePopover = hidePopoverSpy;

      // 1. Informational toast still auto-dismisses after 3,200ms + 200ms fade
      controller.showToast("התראה אינפורמטיבית");
      expect(controller.element.hidden).toBe(false);
      expect(toastEl.querySelector('[data-toast-dismiss="true"]')).toBeNull();
      vi.advanceTimersByTime(3_199);
      expect(toastEl.classList.contains("opacity-100")).toBe(true);
      vi.advanceTimersByTime(1);
      expect(toastEl.classList.contains("opacity-0")).toBe(true);
      vi.advanceTimersByTime(200);
      expect(controller.element.hidden).toBe(true);

      // 2. Actionable toast persists indefinitely when durationMs is omitted
      triggerBtn.focus();
      const onAction = vi.fn();
      controller.showToast("תומר הוסר/ה מהחדר ונחסם/ה מהצטרפות חוזרת ל-5 דקות", {
        action: {
          label: "בטל חסימה",
          ariaLabel: "בטל חסימה ל-תומר",
          onClick: onAction,
        },
      });
      expect(controller.element.hidden).toBe(false);
      expect(toastEl.classList.contains("opacity-100")).toBe(true);

      // Stays open well past old 5,500ms timeout
      vi.advanceTimersByTime(60_000);
      expect(controller.element.hidden).toBe(false);
      expect(toastEl.classList.contains("opacity-100")).toBe(true);

      const actionBtn = toastEl.querySelector<HTMLButtonElement>('[data-toast-action="true"]')!;
      const closeBtn = toastEl.querySelector<HTMLButtonElement>('[data-toast-dismiss="true"]')!;
      expect(actionBtn).not.toBeNull();
      expect(closeBtn).not.toBeNull();
      expect(closeBtn.type).toBe("button");
      expect(closeBtn.getAttribute("aria-label")).toBe("סגור התראה");
      expect(closeBtn.className).toContain("min-h-[44px]");
      expect(closeBtn.className).toContain("min-w-[44px]");

      // Clicking close button while focus is inside the toast dismisses it and restores focus
      closeBtn.focus();
      expect(document.activeElement).toBe(closeBtn);
      closeBtn.click();
      expect(controller.element.hidden).toBe(true);
      expect(toastEl.classList.contains("opacity-0")).toBe(true);
      expect(document.activeElement).toBe(triggerBtn);
      expect(onAction).not.toHaveBeenCalled();

      // 3. Explicit durationMs on actionable toast still auto-dismisses
      controller.showToast("הודעה מתוזמנת", {
        durationMs: 4_000,
        action: { label: "פעולה", onClick: onAction },
      });
      vi.advanceTimersByTime(4_200);
      expect(controller.element.hidden).toBe(true);
    } finally {
      controller.dispose();
      root.remove();
      vi.useRealTimers();
    }
  });

  it("createToastController dismisses actionable toasts on Escape with safe focus restoration and no dialog/kick-confirm conflict", () => {
    const root = document.createElement("div");
    const main = document.createElement("main");
    const outsideBtn = document.createElement("button");
    outsideBtn.type = "button";
    outsideBtn.textContent = "כפתור חיצוני";
    main.appendChild(outsideBtn);
    const modalRoot = document.createElement("div");
    const controller = createToastController(root, modalRoot);
    root.append(main, controller.element, modalRoot);
    document.body.appendChild(root);

    try {
      const toastEl = root.querySelector<HTMLDivElement>("#toast-banner")!;
      toastEl.style.display = "flex";

      // 1. Escape dismisses open actionable toast and restores focus ONLY when focus was inside toast
      outsideBtn.focus();
      controller.showToast("התראה עם פעולה", {
        action: { label: "בטל חסימה", onClick: vi.fn() },
      });
      const actionBtn = toastEl.querySelector<HTMLButtonElement>('[data-toast-action="true"]')!;
      actionBtn.focus();
      expect(document.activeElement).toBe(actionBtn);

      const escInside = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(escInside);
      expect(escInside.defaultPrevented).toBe(true);
      expect(controller.element.hidden).toBe(true);
      expect(document.activeElement).toBe(outsideBtn);

      // 2. Escape when focus is outside toast dismisses toast WITHOUT stealing focus
      const secondBtn = document.createElement("button");
      secondBtn.type = "button";
      secondBtn.textContent = "כפתור שני";
      main.appendChild(secondBtn);
      outsideBtn.focus();
      controller.showToast("התראה שנייה", {
        action: { label: "בטל חסימה", onClick: vi.fn() },
      });
      secondBtn.focus();
      expect(document.activeElement).toBe(secondBtn);
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      expect(controller.element.hidden).toBe(true);
      expect(document.activeElement).toBe(secondBtn);

      // 3. Open <dialog open> blocks Escape dismissal of the actionable toast
      controller.showToast("התראה בזמן מודאל", {
        action: { label: "בטל חסימה", onClick: vi.fn() },
      });
      const openDialog = document.createElement("dialog");
      openDialog.setAttribute("open", "");
      modalRoot.appendChild(openDialog);

      const escWithDialog = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(escWithDialog);
      expect(escWithDialog.defaultPrevented).toBe(false);
      expect(toastEl.classList.contains("opacity-100")).toBe(true);
      openDialog.remove();

      // 4. Armed kick confirmation handles Escape first without dismissing the actionable toast
      const kickGroup = document.createElement("div");
      kickGroup.dataset.kickConfirmGroup = "p_noa";
      main.appendChild(kickGroup);
      outsideBtn.focus();

      const escWithKickConfirm = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(escWithKickConfirm);
      expect(escWithKickConfirm.defaultPrevented).toBe(false);
      expect(toastEl.classList.contains("opacity-100")).toBe(true);

      // Once kick confirmation is dismissed, the next Escape dismisses the actionable toast
      kickGroup.remove();
      const escAfterKickDismiss = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(escAfterKickDismiss);
      expect(escAfterKickDismiss.defaultPrevented).toBe(true);
      expect(controller.element.hidden).toBe(true);
    } finally {
      controller.dispose();
      root.remove();
    }
  });

  it("App dismisses Podium share toast and stops confetti on Podium-to-Home while keeping Play Again post-nav toast", async () => {
    const confettiMod = await import("canvas-confetti");
    const resetMock = vi.mocked(confettiMod.default.reset);

    const writeTextMock = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    const seedPodiumHostSession = (): void => {
      const room = createRoomState("POD99");
      room.phase = "podium";
      room.round = 3;
      room.players["host_POD99"] = {
        id: "host_POD99",
        nickname: "מארח",
        score: 2500,
        streak: 2,
        validRounds: 3,
        firstPlaceCount: 2,
        bestRarityCount: 12,
        connected: true,
        isBot: false,
        isHost: true,
        joinedMidRound: false,
        avatarEmoji: "🦊",
        avatarColor: "indigo",
      };
      room.players["bot_1"] = {
        id: "bot_1",
        nickname: "בוט 1",
        score: 1800,
        streak: 1,
        validRounds: 3,
        firstPlaceCount: 1,
        bestRarityCount: 50,
        connected: true,
        isBot: true,
        isHost: false,
        joinedMidRound: false,
        avatarEmoji: "🦉",
        avatarColor: "emerald",
      };
      saveHostSession({
        roomCode: "POD99",
        relayHostToken: "host_token_test_12345678",
        hostNickname: "מארח",
        localPlayerId: "host_POD99",
        isSolo: false,
        room,
        savedAt: Date.now(),
      });
    };

    // 1) Podium -> Home dismisses share toast and stops confetti
    seedPodiumHostSession();
    const root = document.createElement("div");
    document.body.appendChild(root);
    const dispose = mountNamesisApp(root);
    try {
      await vi.waitFor(() => {
        expect(root.querySelector("#btn-resume-host-session")).not.toBeNull();
      });
      root.querySelector<HTMLButtonElement>("#btn-resume-host-session")!.click();

      await vi.waitFor(() => {
        expect(root.querySelector("#podium-grid")).not.toBeNull();
      });

      root.querySelector<HTMLButtonElement>("#btn-share-summary")!.click();
      await vi.waitFor(() => {
        const toast = root.querySelector<HTMLDivElement>("#toast-banner");
        expect(toast?.classList.contains("opacity-100")).toBe(true);
        expect(toast?.textContent).toContain("הועתק");
      });

      resetMock.mockClear();
      root.querySelector<HTMLButtonElement>("#btn-podium-home")!.click();

      // Confirm exit modal if shown for party host
      await vi.waitFor(() => {
        const confirmBtn = root.querySelector<HTMLButtonElement>(
          "dialog[open] #btn-confirm-exit, dialog[open] button.btn-danger",
        );
        const homeBtn = root.querySelector("#btn-create-room");
        expect(confirmBtn !== null || homeBtn !== null).toBe(true);
      });
      const confirmBtn = root.querySelector<HTMLButtonElement>(
        "dialog[open] #btn-confirm-exit, dialog[open] button.btn-danger",
      );
      if (confirmBtn) {
        confirmBtn.click();
      }

      await vi.waitFor(() => {
        expect(root.querySelector("#btn-create-room")).not.toBeNull();
      });

      const toast = root.querySelector<HTMLDivElement>("#toast-banner")!;
      const toastRegion = root.querySelector<HTMLDivElement>("#toast-region")!;
      expect(toast.classList.contains("opacity-0")).toBe(true);
      expect(toast.classList.contains("opacity-100")).toBe(false);
      expect(toastRegion.hidden).toBe(true);
      expect(toast.textContent?.trim()).toBe("");
      expect(resetMock).toHaveBeenCalled();
    } finally {
      dispose();
    }

    // 2) Podium -> Play Again clears confetti and still displays the post-navigation toast
    seedPodiumHostSession();
    const root2 = document.createElement("div");
    document.body.appendChild(root2);
    const dispose2 = mountNamesisApp(root2);
    try {
      await vi.waitFor(() => {
        expect(root2.querySelector("#btn-resume-host-session")).not.toBeNull();
      });
      root2.querySelector<HTMLButtonElement>("#btn-resume-host-session")!.click();

      await vi.waitFor(() => {
        expect(root2.querySelector("#podium-grid")).not.toBeNull();
      });

      resetMock.mockClear();
      root2.querySelector<HTMLButtonElement>("#btn-play-again")!.click();

      await vi.waitFor(() => {
        expect(root2.querySelector("#btn-start-game")).not.toBeNull();
      });

      const toast2 = root2.querySelector<HTMLDivElement>("#toast-banner")!;
      expect(resetMock).toHaveBeenCalled();
      expect(toast2.classList.contains("opacity-100")).toBe(true);
      expect(toast2.textContent).toContain("חדר מוכן למשחק חדש!");
    } finally {
      dispose2();
    }
  });
});

describe("Card backdrop-filter removal & gameplay aurora pausing", () => {
  it("removes backdrop-filter from card surfaces and blur(88px) from aurora while preserving floating chrome blur and reduced-motion rules", () => {
    const mainCss = readFileSync(resolve(process.cwd(), "src/styles/main.css"), "utf8");

    const glassCardRule = mainCss.match(/\.glass-card\s*\{[\s\S]*?\}/);
    const glassCardHighlightRule = mainCss.match(/\.glass-card-highlight\s*\{[\s\S]*?\}/);
    const glassCardDailyRule = mainCss.match(/\.glass-card-daily\s*\{[\s\S]*?\}/);
    const glassPillRule = mainCss.match(/\.glass-pill\s*\{[\s\S]*?\}/);
    const dialogBackdropRule = mainCss.match(/dialog::backdrop\s*\{[\s\S]*?\}/);
    const toastPillRule = mainCss.match(/\.namesis-toast-pill\s*\{[\s\S]*?\}/);

    expect(glassCardRule).not.toBeNull();
    expect(glassCardHighlightRule).not.toBeNull();
    expect(glassCardDailyRule).not.toBeNull();
    expect(glassPillRule).not.toBeNull();
    expect(dialogBackdropRule).not.toBeNull();
    expect(toastPillRule).not.toBeNull();

    // Repeating card classes must not use backdrop-filter
    expect(glassCardRule![0]).not.toMatch(/backdrop-filter/);
    expect(glassCardHighlightRule![0]).not.toMatch(/backdrop-filter/);
    expect(glassCardDailyRule![0]).not.toMatch(/backdrop-filter/);

    // Small floating chrome & overlay surfaces retain backdrop-filter
    expect(glassPillRule![0]).toMatch(/backdrop-filter:\s*blur\(12px\)/);
    expect(dialogBackdropRule![0]).toMatch(/backdrop-filter:\s*blur\(8px\)/);
    expect(toastPillRule![0]).toMatch(/backdrop-filter:\s*blur\(16px\)/);

    // Aurora pseudo-elements must not apply runtime filter: blur(88px)
    const auroraSharedRule = mainCss.match(
      /\.namesis-aurora::before,\s*\.namesis-aurora::after\s*\{[\s\S]*?\}/,
    );
    const auroraBeforeRule = mainCss.match(/\.namesis-aurora::before\s*\{[\s\S]*?\}/);
    const auroraAfterRule = mainCss.match(/\.namesis-aurora::after\s*\{[\s\S]*?\}/);
    expect(auroraSharedRule).not.toBeNull();
    expect(auroraBeforeRule).not.toBeNull();
    expect(auroraAfterRule).not.toBeNull();
    expect(auroraSharedRule![0]).not.toMatch(/filter:\s*blur\(88px\)/);
    expect(auroraBeforeRule![0]).not.toMatch(/filter:\s*blur\(88px\)/);
    expect(auroraAfterRule![0]).not.toMatch(/filter:\s*blur\(88px\)/);

    // Paused aurora state pauses animations and releases will-change
    const auroraPausedRule = mainCss.match(
      /\.namesis-aurora\[data-aurora-paused="true"\]::before,\s*\.namesis-aurora\[data-aurora-paused="true"\]::after\s*\{[\s\S]*?\}/,
    );
    expect(auroraPausedRule).not.toBeNull();
    expect(auroraPausedRule![0]).toContain("animation-play-state: paused;");
    expect(auroraPausedRule![0]).toContain("will-change: auto;");

    // Reduced-motion safeguard remains intact for aurora pseudo-elements
    const reducedMotionBlock = mainCss.match(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*$/,
    );
    expect(reducedMotionBlock).not.toBeNull();
    expect(reducedMotionBlock![0]).toContain(".namesis-aurora::before,");
    expect(reducedMotionBlock![0]).toContain(".namesis-aurora::after,");
    expect(reducedMotionBlock![0]).toContain("animation: none !important;");
  });

  it("removes backdrop-blur-md from avatarPicker drawer and #scoring-error-banner while retaining it on floating overlays", () => {
    const avatarSource = readFileSync(
      resolve(process.cwd(), "src/ui/components/avatarPicker.ts"),
      "utf8",
    );
    const inputSource = readFileSync(resolve(process.cwd(), "src/ui/screens/input.ts"), "utf8");
    const lobbySource = readFileSync(resolve(process.cwd(), "src/ui/screens/lobby.ts"), "utf8");
    const hostStatusSource = readFileSync(
      resolve(process.cwd(), "src/ui/components/hostStatusBanner.ts"),
      "utf8",
    );

    expect(avatarSource).not.toContain("backdrop-blur-md");
    expect(inputSource).not.toContain("backdrop-blur-md");
    expect(lobbySource).toContain("backdrop-blur-xl");
    expect(hostStatusSource).toContain("backdrop-blur-md");
  });

  it("keeps auroraLayer active on home and lobby, and pauses it on countdown, input, results, and podium", async () => {
    const activePhases = ["countdown", "input", "results", "podium"] as const;

    for (const phase of activePhases) {
      localStorage.clear();
      sessionStorage.clear();
      window.history.replaceState(null, "", "/");
      document.body.innerHTML = "";
      const root = document.createElement("div");
      document.body.appendChild(root);

      const savedRoom = createRoomState("AUR12", { hostPlays: true });
      savedRoom.phase = phase;
      savedRoom.round = phase === "podium" ? savedRoom.settings.roundsCount : 1;
      savedRoom.players["host-AUR12"] = makePlayer({
        id: "host-AUR12",
        nickname: "מארח",
        isHost: true,
        score: 120,
      });
      savedRoom.players["bot-1"] = makePlayer({
        id: "bot-1",
        nickname: "בוט",
        isBot: true,
        score: 80,
      });
      if (phase === "countdown") {
        savedRoom.phaseStartedAt = Date.now();
      } else if (phase === "input") {
        savedRoom.roundEndsAt = Date.now() + 25_000;
        savedRoom.roundRemainingMs = 25_000;
      }

      saveHostSession({
        roomCode: "AUR12",
        relayHostToken: "tok_aurora_12",
        hostNickname: "מארח",
        localPlayerId: "host-AUR12",
        room: savedRoom,
        savedAt: Date.now(),
      });

      const dispose = mountNamesisApp(root);
      try {
        const auroraLayer = root.querySelector<HTMLElement>(".namesis-aurora");
        expect(auroraLayer).not.toBeNull();
        // Active on Home
        expect(auroraLayer!.dataset.auroraPaused).toBe("false");

        // Resume into target gameplay phase -> paused
        const resumeBtn = root.querySelector<HTMLButtonElement>("#btn-resume-host-session");
        expect(resumeBtn).not.toBeNull();
        resumeBtn!.click();
        expect(auroraLayer!.dataset.auroraPaused).toBe("true");
      } finally {
        dispose();
      }
    }

    // Verify Home -> Lobby keeps aurora active, and returning Home stays active
    localStorage.clear();
    document.body.innerHTML = "";
    const root = document.createElement("div");
    document.body.appendChild(root);
    const dispose = mountNamesisApp(root);
    try {
      const auroraLayer = root.querySelector<HTMLElement>(".namesis-aurora")!;
      expect(auroraLayer.dataset.auroraPaused).toBe("false");

      const hostBtn = Array.from(root.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
        b.textContent?.includes("יצירת משחק חדש"),
      );
      expect(hostBtn).toBeDefined();
      hostBtn!.click();

      await vi.waitFor(() => {
        expect(root.querySelector("#btn-start-game")).not.toBeNull();
      });
      expect(auroraLayer.dataset.auroraPaused).toBe("false");
    } finally {
      dispose();
    }
  });
});
