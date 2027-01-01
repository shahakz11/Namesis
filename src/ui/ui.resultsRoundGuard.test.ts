import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { createClientTransport } from "@/network/clientTransport";
import { createHostTransport } from "@/network/hostTransport";
import type { RoomState } from "@/types";
import { installUiTestLifecycle, makePlayer } from "../../tests/helpers/uiTestHarness";
import { getActiveAnnouncerElement, mountAnnouncerScope } from "./announcer";
import { mountNamesisApp } from "./app";
import { createLobbyScreen } from "./screens/lobby";
import { createResultsScreen } from "./screens/results";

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

describe("Guard round increment and disable Next Round button", () => {
  let root: HTMLDivElement;

  const makeResultsRoom = (overrides?: Partial<RoomState>): RoomState => {
    const base = createRoomState("GRD1", {
      roundsCount: 3,
      roundDurationSec: 20,
      countdownSec: 3,
      constraintMode: "classic",
      hostPlays: true,
    });
    base.phase = "results";
    base.round = 1;
    base.constraint = "none";
    base.players = {
      p1: {
        id: "p1",
        nickname: "מארח",
        isHost: true,
        isBot: false,
        avatarEmoji: "🦊",
        avatarColor: "indigo",
        connected: true,
        score: 120,
        streak: 1,
        bestRarityCount: 15,
        firstPlaceCount: 1,
        validRounds: 1,
        joinedMidRound: false,
      },
      p2: {
        id: "p2",
        nickname: "נועה",
        isHost: false,
        isBot: false,
        avatarEmoji: "🦋",
        avatarColor: "pink",
        connected: true,
        score: 80,
        streak: 0,
        bestRarityCount: 500,
        firstPlaceCount: 0,
        validRounds: 1,
        joinedMidRound: false,
      },
    };
    base.roundResults[1] = [
      {
        playerId: "p1",
        nickname: "מארח",
        submittedName: "עתליה",
        canonicalName: "עתליה",
        count: 15,
        status: "valid",
        rank: 1,
        basePoints: 100,
        rarityBonus: 20,
        points: 120,
        rarityTier: "legendary",
        rarityPct: 0.01,
        source: "local_db",
      },
      {
        playerId: "p2",
        nickname: "נועה",
        submittedName: "דניאל",
        canonicalName: "דניאל",
        count: 500,
        status: "valid",
        rank: 2,
        basePoints: 80,
        rarityBonus: 0,
        points: 80,
        rarityTier: "mainstream",
        rarityPct: 1.5,
        source: "local_db",
      },
    ];
    return { ...base, ...overrides };
  };

  beforeEach(() => {
    document.body.innerHTML = "";
    localStorage.clear();
    sessionStorage.clear();
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("toggles #btn-next-round and #next-round-helper live via patch on disconnect, reconnect, and kick", () => {
    const onNextRound = vi.fn();
    const room = makeResultsRoom();
    const view = createResultsScreen(room, "host", "p1", new Map(), {
      onNextRound,
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(view.element);

    // Finish reveal so CTA is unlocked
    root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();

    const nextBtn = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    const helper = root.querySelector<HTMLElement>("#next-round-helper")!;
    const leaderboardCard = root.querySelector<HTMLElement>("#leaderboard-card")!;

    expect(nextBtn.disabled).toBe(false);
    expect(nextBtn.className).toContain("disabled:opacity-45");
    expect(nextBtn.className).toContain("disabled:pointer-events-none");
    expect(nextBtn.hasAttribute("aria-describedby")).toBe(false);
    expect(helper.hidden).toBe(true);

    // Guest disconnects -> button disables, helper shows, clicks are ignored
    const disconnectedRoom = structuredClone(room);
    disconnectedRoom.players.p2!.connected = false;
    view.patch(disconnectedRoom);

    expect(nextBtn.disabled).toBe(true);
    expect(nextBtn.getAttribute("aria-describedby")).toBe("next-round-helper");
    expect(helper.hidden).toBe(false);
    expect(helper.textContent).toBe("נדרשים לפחות 2 שחקנים כדי להתחיל");
    nextBtn.click();
    expect(onNextRound).not.toHaveBeenCalled();

    // Guest reconnects -> button re-enables, helper hides, click works
    const reconnectedRoom = structuredClone(disconnectedRoom);
    reconnectedRoom.players.p2!.connected = true;
    view.patch(reconnectedRoom);

    expect(nextBtn.disabled).toBe(false);
    expect(nextBtn.hasAttribute("aria-describedby")).toBe(false);
    expect(helper.hidden).toBe(true);
    nextBtn.focus();
    expect(document.activeElement).toBe(nextBtn);

    // Host kicks guest while #btn-next-round has focus -> disables and moves focus to #leaderboard-card
    const kickedRoom = structuredClone(reconnectedRoom);
    delete kickedRoom.players.p2;
    view.patch(kickedRoom);

    expect(nextBtn.disabled).toBe(true);
    expect(helper.hidden).toBe(false);
    expect(document.activeElement).toBe(leaderboardCard);

    view.dispose();
  });

  it("transfers finishReveal focus to #leaderboard-card when #btn-next-round is disabled", () => {
    const room = makeResultsRoom();
    room.players.p2!.connected = false;
    const view = createResultsScreen(room, "host", "p1", new Map(), {
      onNextRound: vi.fn(),
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(view.element);

    const skipBtn = root.querySelector<HTMLButtonElement>("#btn-skip-reveal")!;
    const nextBtn = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    const helper = root.querySelector<HTMLElement>("#next-round-helper")!;
    const leaderboardCard = root.querySelector<HTMLElement>("#leaderboard-card")!;

    skipBtn.focus();
    skipBtn.click();

    expect(nextBtn.disabled).toBe(true);
    expect(helper.hidden).toBe(false);
    expect(helper.classList.contains("reveal-card-visible")).toBe(true);
    expect(helper.hasAttribute("aria-hidden")).toBe(false);
    expect(document.activeElement).toBe(leaderboardCard);

    view.dispose();
  });

  it("keeps #btn-next-round enabled on final rounds with 1 active player and in solo sessions with a bot", () => {
    // 1. Final round with only 1 connected player
    const onFinalNext = vi.fn();
    const finalRoom = makeResultsRoom({ round: 3 });
    finalRoom.roundResults[3] = finalRoom.roundResults[1]!;
    finalRoom.players.p2!.connected = false;
    const finalView = createResultsScreen(finalRoom, "host", "p1", new Map(), {
      onNextRound: onFinalNext,
      onPlayCue: vi.fn(),
    });
    root.replaceChildren(finalView.element);
    root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();

    const finalBtn = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    const finalHelper = root.querySelector<HTMLElement>("#next-round-helper")!;
    expect(finalBtn.disabled).toBe(false);
    expect(finalHelper.hidden).toBe(true);
    finalBtn.click();
    expect(onFinalNext).toHaveBeenCalledTimes(1);
    finalView.dispose();

    // 2. Non-final solo round with host + 1 bot
    const onSoloNext = vi.fn();
    const soloRoom = makeResultsRoom({ round: 1 });
    soloRoom.players.p2!.isBot = true;
    soloRoom.players.p2!.connected = false;
    const soloView = createResultsScreen(
      soloRoom,
      "host",
      "p1",
      new Map(),
      {
        onNextRound: onSoloNext,
        onPlayCue: vi.fn(),
      },
      { soloMode: true },
    );
    root.replaceChildren(soloView.element);
    root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();

    const soloBtn = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
    const soloHelper = root.querySelector<HTMLElement>("#next-round-helper")!;
    expect(soloBtn.disabled).toBe(false);
    expect(soloHelper.hidden).toBe(true);
    soloBtn.click();
    expect(onSoloNext).toHaveBeenCalledTimes(1);
    soloView.dispose();
  });

  it("preserves room.round on repeated advanceFromResults attempts with 1 active player, recovers cleanly on reconnect, and still opens Podium on final round", async () => {
    vi.useFakeTimers();
    type HostCallbacksArg = Parameters<typeof createHostTransport>[0];
    let capturedCallbacks: HostCallbacksArg | null = null;
    vi.mocked(createHostTransport).mockImplementationOnce((callbacks) => {
      capturedCallbacks = callbacks;
      let currentCode = "";
      return {
        get status() {
          return "ready" as const;
        },
        get roomCode() {
          return currentCode;
        },
        get relayHostToken() {
          return "mock_relay_token";
        },
        get relayPlayerSenders() {
          return {};
        },
        get playerReconnectTokens() {
          return {};
        },
        start(code: string) {
          currentCode = code;
          callbacks.onPeerStatusChange("ready", code);
        },
        reconnect: vi.fn(),
        broadcast: vi.fn(),
        kickPeer: vi.fn(),
        dispose: vi.fn(),
      };
    });

    const dispose = mountNamesisApp(root);
    try {
      // Create 3-round multiplayer room (host plays + 1 guest)
      root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
      await vi.waitFor(() => {
        expect(root.querySelector("#btn-start-game")).not.toBeNull();
      });
      root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
      root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();
      root.querySelector<HTMLButtonElement>("#btn-toggle-host-plays")!.click();

      expect(capturedCallbacks).not.toBeNull();
      capturedCallbacks!.onClientJoin("peer_noa", "נועה", false);

      // Start Round 1 and reach Round 1 Results
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
      await vi.advanceTimersByTimeAsync(3_500);
      await vi.advanceTimersByTimeAsync(21_000);
      expect(root.textContent).toContain("תוצאות סיבוב 1 מתוך 3");

      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
      const nextBtn = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
      const helper = root.querySelector<HTMLElement>("#next-round-helper")!;
      expect(nextBtn.disabled).toBe(false);
      expect(helper.hidden).toBe(true);

      // Guest disconnects during Round 1 results
      capturedCallbacks!.onPeerDisconnected("peer_noa");
      expect(nextBtn.disabled).toBe(true);
      expect(helper.hidden).toBe(false);
      expect(helper.textContent).toBe("נדרשים לפחות 2 שחקנים כדי להתחיל");

      // Even if advanceFromResults is triggered repeatedly (e.g., stale button state),
      // room.round must NOT increment and must NOT jump to Podium
      for (let i = 0; i < 4; i += 1) {
        nextBtn.disabled = false;
        nextBtn.click();
      }
      expect(root.querySelector("#toast-banner")?.textContent).toBe(
        "נדרשים לפחות 2 שחקנים כדי להתחיל",
      );
      expect(root.querySelector("#podium-grid")).toBeNull();
      expect(root.textContent).toContain("תוצאות סיבוב 1 מתוך 3");

      // Guest reconnects -> CTA re-enables and advances to Round 2 (no skipped rounds)
      capturedCallbacks!.onClientJoin("peer_noa", "נועה", true);
      expect(nextBtn.disabled).toBe(false);
      expect(helper.hidden).toBe(true);

      nextBtn.click();
      await vi.advanceTimersByTimeAsync(3_500);
      await vi.advanceTimersByTimeAsync(21_000);
      expect(root.textContent).toContain("תוצאות סיבוב 2 מתוך 3");

      // Advance to Round 3 (final round)
      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
      root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
      await vi.advanceTimersByTimeAsync(3_500);
      await vi.advanceTimersByTimeAsync(21_000);
      expect(root.textContent).toContain("תוצאות סיבוב 3 מתוך 3");

      // Guest disconnects on final round results -> Podium CTA must stay enabled and open Podium
      root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
      capturedCallbacks!.onPeerDisconnected("peer_noa");
      const finalBtn = root.querySelector<HTMLButtonElement>("#btn-next-round")!;
      const finalHelper = root.querySelector<HTMLElement>("#next-round-helper")!;
      expect(finalBtn.disabled).toBe(false);
      expect(finalHelper.hidden).toBe(true);

      finalBtn.click();
      await vi.waitFor(() => {
        expect(root.querySelector("#podium-grid")).not.toBeNull();
      });
    } finally {
      dispose();
    }
  });

  describe("Lobby ready-up toggle, ready pills, host readiness counter & reset lifecycle", () => {
    it("renders guest ready toggle with aria-pressed and player row ready pills while hiding toggle for spectators", () => {
      const room: RoomState = {
        ...createRoomState("RDY10"),
        phase: "lobby",
        players: {
          p_noa: makePlayer({ id: "p_noa", nickname: "נועה", ready: false }),
          p_dan: makePlayer({ id: "p_dan", nickname: "דניאל", ready: true }),
          bot_1: makePlayer({ id: "bot_1", nickname: "בוט", isBot: true, ready: true }),
        },
      };
      const onToggleReady = vi.fn();
      const guestLobby = createLobbyScreen(
        room,
        "player",
        "p_noa",
        "ready",
        "https://namesis.app/",
        "מארח",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onToggleReady,
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
        },
      );

      const readyBtn = guestLobby.element.querySelector<HTMLButtonElement>("#btn-toggle-ready")!;
      expect(readyBtn).not.toBeNull();
      expect(readyBtn.textContent).toBe("מוכן!");
      expect(readyBtn.getAttribute("aria-pressed")).toBe("false");

      // Only connected human guest with ready: true shows the green pill (bots never show it)
      const initialBadges = guestLobby.element.querySelectorAll('[data-ready-badge="true"]');
      expect(initialBadges).toHaveLength(1);
      expect(initialBadges[0]?.textContent).toBe("✓ מוכן");

      // Clicking toggles ready to true
      readyBtn.click();
      expect(onToggleReady).toHaveBeenCalledTimes(1);
      expect(onToggleReady).toHaveBeenLastCalledWith(true);

      // Patching room with p_noa ready updates toggle button and adds ready pill
      const updatedRoom: RoomState = {
        ...room,
        players: {
          ...room.players,
          p_noa: { ...room.players["p_noa"]!, ready: true },
        },
      };
      guestLobby.patch(updatedRoom, "ready");
      expect(readyBtn.textContent).toBe("מוכן!");
      expect(readyBtn.getAttribute("aria-pressed")).toBe("true");
      expect(readyBtn.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
      expect(guestLobby.element.querySelectorAll('[data-ready-badge="true"]')).toHaveLength(2);

      // Clicking again toggles ready to false
      readyBtn.click();
      expect(onToggleReady).toHaveBeenCalledTimes(2);
      expect(onToggleReady).toHaveBeenLastCalledWith(false);
      guestLobby.dispose();

      // Spectator lobby does NOT render the ready toggle button
      const spectatorLobby = createLobbyScreen(
        room,
        "spectator",
        "spec_1",
        "ready",
        "https://namesis.app/",
        "מארח",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onToggleReady: vi.fn(),
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
        },
      );
      expect(spectatorLobby.element.querySelector("#btn-toggle-ready")).toBeNull();
      spectatorLobby.dispose();
    });

    it("shows non-blocking host readiness counter for connected human guests only and hides it when none are connected or in solo mode", () => {
      const room: RoomState = {
        ...createRoomState("RDY11"),
        phase: "lobby",
        players: {
          host_ABC12: makePlayer({
            id: "host_ABC12",
            nickname: "מארח",
            isHost: true,
            ready: true,
          }),
          bot_1: makePlayer({ id: "bot_1", nickname: "בוט", isBot: true, ready: true }),
          p_noa: makePlayer({ id: "p_noa", nickname: "נועה", connected: true, ready: true }),
          p_dan: makePlayer({ id: "p_dan", nickname: "דניאל", connected: true, ready: true }),
          p_itai: makePlayer({ id: "p_itai", nickname: "איתי", connected: true, ready: false }),
          p_off: makePlayer({ id: "p_off", nickname: "מנותק", connected: false, ready: true }),
        },
      };
      const hostLobby = createLobbyScreen(
        room,
        "host",
        null,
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

      const counter = hostLobby.element.querySelector<HTMLElement>("#lobby-ready-counter")!;
      const startBtn = hostLobby.element.querySelector<HTMLButtonElement>("#btn-start-game")!;
      expect(counter).not.toBeNull();
      expect(counter.hidden).toBe(false);
      expect(counter.textContent).toContain("2/3 מוכנים");
      expect(startBtn.disabled).toBe(false);

      // Only the 2 ready connected human guests get ready badges (not host, bot, or disconnected)
      expect(hostLobby.element.querySelectorAll('[data-ready-badge="true"]')).toHaveLength(2);

      // Even when 0/3 guests are ready, start remains enabled (non-blocking)
      hostLobby.patch(
        {
          ...room,
          players: {
            ...room.players,
            p_noa: { ...room.players["p_noa"]!, ready: false },
            p_dan: { ...room.players["p_dan"]!, ready: false },
          },
        },
        "ready",
      );
      expect(counter.hidden).toBe(false);
      expect(counter.textContent).toContain("0/3 מוכנים");
      expect(startBtn.disabled).toBe(false);

      // When 0 human guests are connected (only host + bot), counter hides
      hostLobby.patch(
        {
          ...room,
          players: {
            host_ABC12: room.players["host_ABC12"]!,
            bot_1: room.players["bot_1"]!,
          },
        },
        "ready",
      );
      expect(counter.hidden).toBe(true);
      expect(startBtn.disabled).toBe(false);
      hostLobby.dispose();

      // Solo mode never displays readiness counter
      const soloLobby = createLobbyScreen(
        room,
        "host",
        "host_ABC12",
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
        { soloMode: true },
      );
      expect(soloLobby.element.querySelector<HTMLElement>("#lobby-ready-counter")!.hidden).toBe(
        true,
      );
      soloLobby.dispose();
    });

    it("syncs guest ready toggles on host, clears ready on disconnect/round-start/rematch, and supports optimistic guest toggle", async () => {
      vi.useFakeTimers();
      const root = document.createElement("div");
      document.body.appendChild(root);

      type HostCallbacksArg = Parameters<typeof createHostTransport>[0];
      let capturedCallbacks: HostCallbacksArg | null = null;
      const broadcastedRooms: RoomState[] = [];

      vi.mocked(createHostTransport).mockImplementationOnce((callbacks) => {
        capturedCallbacks = callbacks;
        let currentCode = "";
        return {
          get status() {
            return "ready" as const;
          },
          get roomCode() {
            return currentCode;
          },
          get relayHostToken() {
            return "mock_relay_token";
          },
          get relayPlayerSenders() {
            return {};
          },
          get playerReconnectTokens() {
            return {};
          },
          start(code: string) {
            currentCode = code;
            callbacks.onPeerStatusChange("ready", code);
          },
          reconnect: vi.fn(),
          broadcast: vi.fn((r: RoomState) => {
            broadcastedRooms.push(structuredClone(r));
          }),
          kickPeer: vi.fn(),
          dispose: vi.fn(),
        };
      });

      const dispose = mountNamesisApp(root);
      try {
        root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.waitFor(() => {
          expect(root.querySelector("#btn-start-game")).not.toBeNull();
        });

        // Use 3 rounds and 20s timer for fast game completion
        root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
        root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();

        expect(capturedCallbacks).not.toBeNull();
        capturedCallbacks!.onClientJoin("peer_noa", "נועה", false);
        capturedCallbacks!.onClientJoin("peer_dan", "דניאל", false);

        const counter = root.querySelector<HTMLElement>("#lobby-ready-counter")!;
        expect(counter.hidden).toBe(false);
        expect(counter.textContent).toContain("0/2 מוכנים");

        // Guest 1 marks ready -> counter updates to 1/2 and badge appears
        capturedCallbacks!.onClientSetReady?.("peer_noa", true);
        expect(counter.textContent).toContain("1/2 מוכנים");
        expect(root.querySelectorAll('[data-ready-badge="true"]')).toHaveLength(1);

        // Guest 1 disconnects -> ready cleared, counter shows 0/1
        capturedCallbacks!.onPeerDisconnected("peer_noa");
        expect(counter.textContent).toContain("0/1 מוכנים");
        expect(root.querySelectorAll('[data-ready-badge="true"]')).toHaveLength(0);

        // Guest 1 rejoins -> ready stays false (0/2)
        capturedCallbacks!.onClientJoin("peer_noa", "נועה", true);
        expect(counter.textContent).toContain("0/2 מוכנים");

        // Both guests mark ready -> 2/2 מוכנים
        capturedCallbacks!.onClientSetReady?.("peer_noa", true);
        capturedCallbacks!.onClientSetReady?.("peer_dan", true);
        expect(counter.textContent).toContain("2/2 מוכנים");

        // Start Round 1 -> ready flags reset to false on round start
        broadcastedRooms.length = 0;
        root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
        const roundStartBroadcast = broadcastedRooms.find((r) => r.phase === "countdown");
        expect(roundStartBroadcast).toBeDefined();
        expect(roundStartBroadcast!.players["peer_noa"]?.ready).toBe(false);
        expect(roundStartBroadcast!.players["peer_dan"]?.ready).toBe(false);

        // Play through all 3 rounds to Podium, then click Play Again to return to lobby
        for (let r = 1; r <= 3; r += 1) {
          await vi.advanceTimersByTimeAsync(3_500);
          await vi.advanceTimersByTimeAsync(21_000);
          root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
          root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
        }
        await vi.waitFor(() => {
          expect(root.querySelector("#btn-play-again")).not.toBeNull();
        });

        root.querySelector<HTMLButtonElement>("#btn-play-again")!.click();
        await vi.waitFor(() => {
          expect(root.querySelector("#lobby-ready-counter")).not.toBeNull();
        });

        // After rematch reset, readiness is 0/2 with no ready badges
        const rematchCounter = root.querySelector<HTMLElement>("#lobby-ready-counter")!;
        expect(rematchCounter.textContent).toContain("0/2 מוכנים");
        expect(root.querySelectorAll('[data-ready-badge="true"]')).toHaveLength(0);
      } finally {
        dispose();
        root.remove();
        vi.useRealTimers();
      }
    });

    it("disables #btn-toggle-ready with connecting/reconnecting labels when peerStatus !== 'ready' and re-enables when ready", () => {
      const room: RoomState = {
        ...createRoomState("RDY12"),
        phase: "lobby",
        players: {
          host_RDY12: makePlayer({ id: "host_RDY12", nickname: "מארח", isHost: true }),
          p_noa: makePlayer({ id: "p_noa", nickname: "נועה", ready: false }),
        },
      };
      const onToggleReady = vi.fn();
      const guestLobby = createLobbyScreen(
        room,
        "player",
        "p_noa",
        "connecting",
        "https://namesis.app/",
        "מארח",
        {
          onUpdateSettings: vi.fn(),
          onToggleHostPlays: vi.fn(),
          onHostNicknameChange: vi.fn(),
          onToggleReady,
          onAddBot: vi.fn(),
          onKickPlayer: vi.fn(),
          onStartGame: vi.fn(),
          onNotify: vi.fn(),
        },
      );

      const readyBtn = guestLobby.element.querySelector<HTMLButtonElement>("#btn-toggle-ready")!;
      expect(readyBtn.disabled).toBe(true);
      expect(readyBtn.textContent).toBe("מתחבר לחדר...");
      readyBtn.click();
      expect(onToggleReady).not.toHaveBeenCalled();

      // Reconnecting & offline states remain disabled with reconnecting label
      guestLobby.patch(room, "reconnecting");
      expect(readyBtn.disabled).toBe(true);
      expect(readyBtn.textContent).toBe("מתחבר מחדש...");
      readyBtn.click();
      expect(onToggleReady).not.toHaveBeenCalled();

      guestLobby.patch(room, "offline");
      expect(readyBtn.disabled).toBe(true);
      expect(readyBtn.textContent).toBe("מתחבר מחדש...");

      // Re-enables automatically once peerStatus becomes "ready"
      guestLobby.patch(room, "ready");
      expect(readyBtn.disabled).toBe(false);
      expect(readyBtn.textContent).toBe("מוכן!");
      readyBtn.click();
      expect(onToggleReady).toHaveBeenCalledTimes(1);
      expect(onToggleReady).toHaveBeenLastCalledWith(true);
      guestLobby.dispose();
    });

    it("styles #lobby-ready-counter neutrally until all human guests are ready and routes updates through the shared polite announcer", () => {
      const unmountAnnouncer = mountAnnouncerScope(root, "root");
      const getPoliteText = (): string => {
        const announcer = getActiveAnnouncerElement()!;
        const slots = announcer.querySelectorAll<HTMLElement>(
          '[data-namesis-live-region="polite"]',
        );
        return `${slots[0]?.textContent ?? ""}${slots[1]?.textContent ?? ""}`;
      };

      try {
        const baseRoom: RoomState = {
          ...createRoomState("RDY13"),
          phase: "lobby",
          players: {
            host_RDY13: makePlayer({ id: "host_RDY13", nickname: "מארח", isHost: true }),
            bot_1: makePlayer({ id: "bot_1", nickname: "בוט", isBot: true }),
          },
        };
        const hostLobby = createLobbyScreen(
          baseRoom,
          "host",
          "host_RDY13",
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
        root.appendChild(hostLobby.element);

        const counter = hostLobby.element.querySelector<HTMLElement>("#lobby-ready-counter")!;
        const startBtn = hostLobby.element.querySelector<HTMLButtonElement>("#btn-start-game")!;

        // Visual pill must not carry role="status" or aria-live
        expect(counter.getAttribute("role")).toBeNull();
        expect(counter.getAttribute("aria-live")).toBeNull();
        expect(counter.hidden).toBe(true);

        // 0/2 ready -> neutral slate surface + waiting icon
        const twoGuestsZeroReady: RoomState = {
          ...baseRoom,
          players: {
            ...baseRoom.players,
            p_noa: makePlayer({ id: "p_noa", nickname: "נועה", connected: true, ready: false }),
            p_dan: makePlayer({ id: "p_dan", nickname: "דניאל", connected: true, ready: false }),
          },
        };
        hostLobby.patch(twoGuestsZeroReady, "ready");
        expect(counter.hidden).toBe(false);
        expect(counter.dataset["readyState"]).toBe("waiting");
        expect(counter.className).toContain("bg-slate-900/90");
        expect(counter.className).not.toContain("bg-emerald-950/90");
        expect(
          counter.querySelector<HTMLElement>("[data-ready-counter-icon]")?.dataset[
            "readyCounterIcon"
          ],
        ).toBe("waiting");
        expect(startBtn.disabled).toBe(false);

        // 1/2 ready -> still neutral slate + waiting icon, shared polite announcer updates
        hostLobby.patch(
          {
            ...twoGuestsZeroReady,
            players: {
              ...twoGuestsZeroReady.players,
              p_noa: { ...twoGuestsZeroReady.players["p_noa"]!, ready: true },
            },
          },
          "ready",
        );
        expect(counter.dataset["readyState"]).toBe("waiting");
        expect(counter.className).toContain("bg-slate-900/90");
        expect(counter.className).not.toContain("bg-emerald-950/90");
        expect(getPoliteText()).toBe("1/2 מוכנים");

        // 2/2 ready -> emerald surface + checkmark icon, shared polite announcer updates
        hostLobby.patch(
          {
            ...twoGuestsZeroReady,
            players: {
              ...twoGuestsZeroReady.players,
              p_noa: { ...twoGuestsZeroReady.players["p_noa"]!, ready: true },
              p_dan: { ...twoGuestsZeroReady.players["p_dan"]!, ready: true },
            },
          },
          "ready",
        );
        expect(counter.dataset["readyState"]).toBe("all-ready");
        expect(counter.className).toContain("bg-emerald-950/90");
        expect(counter.className).not.toContain("bg-slate-900/90");
        expect(
          counter.querySelector<HTMLElement>("[data-ready-counter-icon]")?.dataset[
            "readyCounterIcon"
          ],
        ).toBe("all-ready");
        expect(getPoliteText()).toBe("2/2 מוכנים");

        // All human guests leave -> pill hides
        hostLobby.patch(baseRoom, "ready");
        expect(counter.hidden).toBe(true);
        hostLobby.dispose();
        hostLobby.element.remove();
      } finally {
        unmountAnnouncer();
      }
    });

    it("resets guest ready flags with notices on core match rule changes while preserving them for non-gameplay toggles", async () => {
      const root = document.createElement("div");
      document.body.appendChild(root);

      type HostCallbacksArg = Parameters<typeof createHostTransport>[0];
      let capturedCallbacks: HostCallbacksArg | null = null;
      const broadcastedRooms: RoomState[] = [];

      vi.mocked(createHostTransport).mockImplementationOnce((callbacks) => {
        capturedCallbacks = callbacks;
        let currentCode = "";
        return {
          get status() {
            return "ready" as const;
          },
          get roomCode() {
            return currentCode;
          },
          get relayHostToken() {
            return "mock_relay_token";
          },
          get relayPlayerSenders() {
            return {};
          },
          get playerReconnectTokens() {
            return {};
          },
          start(code: string) {
            currentCode = code;
            callbacks.onPeerStatusChange("ready", code);
          },
          reconnect: vi.fn(),
          broadcast: vi.fn((r: RoomState) => {
            broadcastedRooms.push(structuredClone(r));
          }),
          kickPeer: vi.fn(),
          dispose: vi.fn(),
        };
      });

      const dispose = mountNamesisApp(root);
      try {
        root.querySelector<HTMLButtonElement>("#btn-create-room")!.click();
        await vi.waitFor(() => {
          expect(root.querySelector("#btn-start-game")).not.toBeNull();
        });

        capturedCallbacks!.onClientJoin("peer_noa", "נועה", false);
        capturedCallbacks!.onClientJoin("peer_dan", "דניאל", false);
        capturedCallbacks!.onClientSetReady?.("peer_noa", true);
        capturedCallbacks!.onClientSetReady?.("peer_dan", true);

        const counter = root.querySelector<HTMLElement>("#lobby-ready-counter")!;
        expect(counter.textContent).toContain("2/2 מוכנים");
        expect(counter.dataset["readyState"]).toBe("all-ready");

        // Non-gameplay toggle (allowSpectators) preserves guest ready flags
        root.querySelector<HTMLButtonElement>("#btn-toggle-allow-spectators")!.click();
        expect(counter.textContent).toContain("2/2 מוכנים");
        expect(counter.dataset["readyState"]).toBe("all-ready");

        // Core rule change: rounds count -> resets ready flags, broadcasts, shows neutral 0/2 + notice
        broadcastedRooms.length = 0;
        root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
        expect(counter.textContent).toContain("0/2 מוכנים");
        expect(counter.dataset["readyState"]).toBe("waiting");
        expect(broadcastedRooms.at(-1)?.players["peer_noa"]?.ready).toBe(false);
        expect(broadcastedRooms.at(-1)?.players["peer_dan"]?.ready).toBe(false);
        expect(root.querySelector("#toast-banner")?.textContent).toContain(
          "חוקי המשחק עודכנו — האורחים צריכים לסמן מוכנות מחדש",
        );

        // Ready up again, then change timer duration -> resets again
        capturedCallbacks!.onClientSetReady?.("peer_noa", true);
        expect(counter.textContent).toContain("1/2 מוכנים");
        root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();
        expect(counter.textContent).toContain("0/2 מוכנים");

        // Ready up again, then change constraint mode -> resets again
        capturedCallbacks!.onClientSetReady?.("peer_noa", true);
        expect(counter.textContent).toContain("1/2 מוכנים");
        root.querySelector<HTMLButtonElement>("#btn-mode-spicy")!.click();
        expect(counter.textContent).toContain("0/2 מוכנים");

        // Ready up again, then switch to custom mode and toggle a custom rule -> resets again
        capturedCallbacks!.onClientSetReady?.("peer_noa", true);
        root.querySelector<HTMLButtonElement>("#btn-mode-custom")!.click();
        expect(counter.textContent).toContain("0/2 מוכנים");

        capturedCallbacks!.onClientSetReady?.("peer_noa", true);
        const firstCustomCheckbox = root.querySelector<HTMLInputElement>(
          "#custom-rule-pool-drawer input[type='checkbox']",
        )!;
        firstCustomCheckbox.click();
        expect(counter.textContent).toContain("0/2 מוכנים");

        // Ready up again, then change country -> resets again
        capturedCallbacks!.onClientSetReady?.("peer_noa", true);
        expect(counter.textContent).toContain("1/2 מוכנים");
        root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")!.click();
        expect(counter.textContent).toContain("0/2 מוכנים");
      } finally {
        dispose();
        root.remove();
      }
    });

    it("shows a feedback toast when guest setReady returns false and notifies guest when host rule change resets ready", async () => {
      const root = document.createElement("div");
      document.body.appendChild(root);

      type ClientCallbacksArg = Parameters<typeof createClientTransport>[0];
      let capturedClientCallbacks: ClientCallbacksArg | null = null;
      let setReadyReturnValue = false;

      vi.mocked(createClientTransport).mockImplementationOnce((callbacks) => {
        capturedClientCallbacks = callbacks;
        return {
          get status() {
            return "ready" as const;
          },
          get isLocalTab() {
            return false;
          },
          get reconnectState() {
            return {
              state: "idle" as const,
              attempt: 0,
              maxAttempts: 3,
              reason: null,
            };
          },
          connect: vi.fn(),
          reconnect: vi.fn(),
          leave: vi.fn(),
          submitGuess: vi.fn().mockResolvedValue(true),
          sendReaction: vi.fn(),
          updateAvatar: vi.fn(),
          updateNickname: vi.fn(),
          setReady: vi.fn(() => setReadyReturnValue),
          claimSeat: vi.fn(),
          dispose: vi.fn(),
        };
      });

      const dispose = mountNamesisApp(root);
      try {
        const roomInput = root.querySelector<HTMLInputElement>("#inp-room")!;
        const nickInput = root.querySelector<HTMLInputElement>("#inp-nick")!;
        roomInput.value = "RDY99";
        roomInput.dispatchEvent(new Event("input", { bubbles: true }));
        nickInput.value = "נועה";
        nickInput.dispatchEvent(new Event("input", { bubbles: true }));
        root.querySelector<HTMLButtonElement>("#btn-join-room")!.click();

        await vi.waitFor(() => {
          expect(capturedClientCallbacks).not.toBeNull();
        });

        const initialRoom: RoomState = {
          ...createRoomState("RDY99"),
          version: 1,
          updatedAt: 1000,
          phase: "lobby",
          players: {
            host_RDY99: makePlayer({ id: "host_RDY99", nickname: "מארח", isHost: true }),
            p_noa: makePlayer({ id: "p_noa", nickname: "נועה", ready: false }),
          },
        };
        capturedClientCallbacks!.onStatusChange("ready");
        capturedClientCallbacks!.onJoinAck({
          type: "JOIN_ACK",
          accepted: true,
          playerId: "p_noa",
          assignedNickname: "נועה",
          role: "player",
          room: initialRoom,
        });

        await vi.waitFor(() => {
          expect(root.querySelector("#btn-toggle-ready")).not.toBeNull();
        });

        const readyBtn = root.querySelector<HTMLButtonElement>("#btn-toggle-ready")!;
        // When setReady returns false, show feedback toast instead of silent drop
        setReadyReturnValue = false;
        readyBtn.click();
        expect(root.querySelector("#toast-banner")?.textContent).toContain(
          "לא ניתן לעדכן מוכנות בזמן חיבור מחדש",
        );
        expect(readyBtn.getAttribute("aria-pressed")).toBe("false");

        // When setReady succeeds, optimistic ready sets aria-pressed="true"
        setReadyReturnValue = true;
        readyBtn.click();
        expect(readyBtn.getAttribute("aria-pressed")).toBe("true");

        // Host broadcasts a core rule change (roundsCount: 3) that resets p_noa.ready to false
        capturedClientCallbacks!.onRoomSync(
          {
            ...initialRoom,
            version: 2,
            updatedAt: 2000,
            settings: {
              ...initialRoom.settings,
              roundsCount: 3,
            },
            players: {
              ...initialRoom.players,
              p_noa: { ...initialRoom.players["p_noa"]!, ready: false },
            },
          },
          2000,
        );
        expect(readyBtn.getAttribute("aria-pressed")).toBe("false");
        expect(root.querySelector("#toast-banner")?.textContent).toContain(
          "המארח עדכן את חוקי המשחק — לחצו שוב על מוכן לאישור",
        );
      } finally {
        dispose();
        root.remove();
      }
    });
  });
});
