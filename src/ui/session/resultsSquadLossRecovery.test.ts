import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { canStartTeamGame, ensureRoomTeams } from "@/engine/teams";
import { resetI18nForTests, setLocale } from "@/i18n";
import { DEFAULT_GAME_SETTINGS, type Player, type RoomState } from "@/types";
import { constraintsLoader } from "../loaders/engineLoaders";
import { createAutoAdvanceDock } from "../screens/results/autoAdvanceDock";
import { createPhaseTimer } from "./phaseTimer";
import { createRoundOrchestrator } from "./roundOrchestrator";
import { createInitialSessionState } from "./types";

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

function makeTeamResultsRoom(overrides: Partial<RoomState> = {}): RoomState {
  const room = createRoomState("TEAM", {
    ...DEFAULT_GAME_SETTINGS,
    teamMode: true,
    teamCount: 2,
    roundsCount: 3,
    resultsAutoAdvanceSec: 15,
  });
  ensureRoomTeams(room, "en");
  room.phase = "results";
  room.round = 1;
  room.roundToken = 1;
  room.players = {
    host_TEAM: makePlayer({
      id: "host_TEAM",
      nickname: "Host",
      isHost: true,
      connected: true,
      score: 120,
      teamId: "team_1",
    }),
    p2: makePlayer({
      id: "p2",
      nickname: "Alice",
      connected: true,
      score: 70,
      teamId: "team_1",
    }),
    p3: makePlayer({
      id: "p3",
      nickname: "Dana",
      connected: false,
      score: 50,
      teamId: "team_2",
    }),
  };
  room.roundResults[1] = [
    {
      playerId: "host_TEAM",
      nickname: "Host",
      teamId: "team_1",
      submittedName: "אלישבע",
      canonicalName: "אלישבע",
      count: 12,
      status: "valid",
      rank: 1,
      basePoints: 100,
      rarityBonus: 20,
      multiplier: 1,
      points: 120,
      rarityTier: "legendary",
      rarityPct: 96,
      source: "local_db",
    },
  ];
  return { ...room, ...overrides };
}

describe("Results Team Mode squad-loss recovery", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    resetI18nForTests();
    await setLocale("en");
    document.body.innerHTML = "";
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  describe("phaseTimer eligibility & countdown halt", () => {
    it("blocks auto-advance and halts active countdown when fewer than two squads remain active", () => {
      const state = createInitialSessionState();
      const room = makeTeamResultsRoom();
      room.players["p3"]!.connected = true;
      state.room = room;
      state.role = "host";

      const broadcastHostRoom = vi.fn();
      const patch = vi.fn();
      const updateAutoAdvanceTimer = vi.fn();
      state.mountedView = {
        key: "results-1",
        screen: "room",
        phase: "results",
        round: 1,
        results: {
          element: document.createElement("div"),
          patch,
          updateAutoAdvanceTimer,
          skipReveal: () => false,
          dispose: () => {},
        },
      };

      const phaseTimer = createPhaseTimer({
        state,
        services: { isDisposed: () => false },
        playCue: vi.fn(),
        broadcastHostRoom,
        syncAmbientMusic: vi.fn(),
        beginInputPhase: vi.fn(),
        finalizeRound: vi.fn(async () => {}),
        advanceFromResults: vi.fn(),
        pauseBotTimeouts: vi.fn(),
        resumeBotTimeouts: vi.fn(),
        fastForwardPendingBots: vi.fn(),
        areAllActiveHumansSubmitted: () => true,
        isBotsFastForwarding: () => false,
      });

      expect(phaseTimer.canAutoAdvanceFromResults(room)).toBe(true);
      phaseTimer.startResultsAutoAdvanceIfEligible();
      expect(phaseTimer.hasActivePhaseTimer()).toBe(true);

      // Opposing squad empties
      room.players["p3"]!.connected = false;
      expect(phaseTimer.canAutoAdvanceFromResults(room)).toBe(false);
      expect(phaseTimer.stopResultsAutoAdvanceIfIneligible(room)).toBe(true);
      expect(phaseTimer.hasActivePhaseTimer()).toBe(false);
      expect(room.roundRemainingMs).toBe(0);
      expect(room.roundEndsAt).toBeNull();
      expect(broadcastHostRoom).toHaveBeenCalled();

      // Final round still allows auto-advance to Podium even with one squad empty
      room.round = room.settings.roundsCount;
      expect(phaseTimer.canAutoAdvanceFromResults(room)).toBe(true);
    });
  });

  describe("autoAdvanceDock squad-loss banner & focus management", () => {
    it("shows host recovery banner, moves focus off disabled Next Round, wires actions, and auto-recovers on reconnect", () => {
      const room = makeTeamResultsRoom();
      room.players["p3"]!.connected = true;

      const fallback = document.createElement("div");
      fallback.tabIndex = -1;
      const onNextRound = vi.fn();
      const onAutoBalanceAndContinue = vi.fn();
      const onEndMatchEarly = vi.fn();

      const dock = createAutoAdvanceDock({
        initialRoom: room,
        isHost: true,
        isSoloMode: false,
        isDailyChallenge: false,
        isFinalRound: false,
        initialSingleKeyShortcuts: false,
        isRevealComplete: () => true,
        getDisabledFocusFallback: () => fallback,
        onNextRound,
        onAutoBalanceAndContinue,
        onEndMatchEarly,
      });

      document.body.append(fallback, dock.recoveryBanner, dock.nextRoundHelper!, dock.element);
      expect(dock.recoveryBanner.hidden).toBe(true);
      expect(dock.nextRoundBtn?.disabled).toBe(false);

      // Focus Next Round, then disconnect the only player on team_2
      dock.nextRoundBtn?.focus();
      expect(document.activeElement).toBe(dock.nextRoundBtn);

      room.players["p3"]!.connected = false;
      dock.syncRoom(room);

      const autoBalanceBtn = dock.recoveryBanner.querySelector<HTMLButtonElement>(
        "#btn-results-auto-balance",
      );
      const endMatchBtn =
        dock.recoveryBanner.querySelector<HTMLButtonElement>("#btn-results-end-match");
      expect(dock.recoveryBanner.hidden).toBe(false);
      expect(dock.element.hidden).toBe(true);
      expect(dock.nextRoundBtn?.disabled).toBe(true);
      expect(dock.nextRoundHelper?.hidden).toBe(true);
      expect(document.activeElement).toBe(autoBalanceBtn);

      autoBalanceBtn?.click();
      endMatchBtn?.click();
      expect(onAutoBalanceAndContinue).toHaveBeenCalledTimes(1);
      expect(onEndMatchEarly).toHaveBeenCalledTimes(1);

      // Disconnected player reconnects and restores second active squad
      room.players["p3"]!.connected = true;
      dock.syncRoom(room);
      expect(dock.recoveryBanner.hidden).toBe(true);
      expect(dock.element.hidden).toBe(false);
      expect(dock.nextRoundBtn?.disabled).toBe(false);
      expect(document.activeElement).toBe(dock.nextRoundBtn);
    });

    it("renders guest waiting status during squad loss and hides on reconnect", () => {
      const room = makeTeamResultsRoom();
      const fallback = document.createElement("div");

      const dock = createAutoAdvanceDock({
        initialRoom: room,
        isHost: false,
        isSoloMode: false,
        isDailyChallenge: false,
        isFinalRound: false,
        initialSingleKeyShortcuts: false,
        isRevealComplete: () => true,
        getDisabledFocusFallback: () => fallback,
        onNextRound: vi.fn(),
      });

      expect(dock.recoveryBanner.hidden).toBe(false);
      expect(dock.element.hidden).toBe(true);
      expect(dock.recoveryBanner.querySelector("button")).toBeNull();
      expect(dock.recoveryBanner.textContent).toContain("One squad is empty");

      room.players["p3"]!.connected = true;
      dock.syncRoom(room);
      expect(dock.recoveryBanner.hidden).toBe(true);
      expect(dock.element.hidden).toBe(false);
    });

    it("does not show recovery banner on final round or when fewer than 2 active players remain", () => {
      const finalRoundRoom = makeTeamResultsRoom({ round: 3 });
      const finalDock = createAutoAdvanceDock({
        initialRoom: finalRoundRoom,
        isHost: true,
        isSoloMode: false,
        isDailyChallenge: false,
        isFinalRound: true,
        initialSingleKeyShortcuts: false,
        isRevealComplete: () => true,
        getDisabledFocusFallback: () => document.createElement("div"),
        onNextRound: vi.fn(),
      });
      expect(finalDock.recoveryBanner.hidden).toBe(true);
      expect(finalDock.nextRoundBtn?.disabled).toBe(false);

      const onePlayerRoom = makeTeamResultsRoom();
      onePlayerRoom.players["p2"]!.connected = false;
      const onePlayerDock = createAutoAdvanceDock({
        initialRoom: onePlayerRoom,
        isHost: true,
        isSoloMode: false,
        isDailyChallenge: false,
        isFinalRound: false,
        initialSingleKeyShortcuts: false,
        isRevealComplete: () => true,
        getDisabledFocusFallback: () => document.createElement("div"),
        onNextRound: vi.fn(),
      });
      expect(onePlayerDock.recoveryBanner.hidden).toBe(true);
      expect(onePlayerDock.nextRoundBtn?.disabled).toBe(true);
      expect(onePlayerDock.nextRoundHelper?.hidden).toBe(false);
    });
  });

  describe("roundOrchestrator rebalance & early podium actions", () => {
    function makeOrchestratorFixture() {
      const state = createInitialSessionState();
      state.room = makeTeamResultsRoom();
      state.role = "host";
      state.localPlayerId = "host_TEAM";

      const showToast = vi.fn();
      const broadcastHostRoom = vi.fn();
      const syncScreenView = vi.fn();
      const stopPhaseTimer = vi.fn();
      const startSyncedPhaseTimer = vi.fn();

      const orchestrator = createRoundOrchestrator({
        state,
        services: {
          connectivity: { isOffline: () => false } as never,
          toastController: { showToast } as never,
          isDisposed: () => false,
          getActiveUiLocale: () => "en",
        },
        profile: { getPreferredAvatar: () => ({ emoji: "🦊", color: "indigo" }) },
        playCue: vi.fn(),
        getSyncDb: () => null,
        ensureHostDb: vi.fn(async () => ({}) as never),
        getNamesDbLoadErrToast: () => "db error",
        getActiveCountry: () => "IL",
        getActiveNormalizer: () => ({
          country: "IL",
          normalize: (raw) => raw.trim(),
          toDedupeKey: (raw) => raw.trim(),
        }),
        broadcastHostRoom,
        syncScreenView,
        patchActiveRoomView: vi.fn(),
        patchInputRoomView: vi.fn(),
        leaveToHome: vi.fn(),
        stopPhaseTimer,
        computeCurrentRemainingMs: () => 0,
        startSyncedPhaseTimer,
        setRoundExtensionsUsed: vi.fn(),
        setResultsAutoAdvancePauseReason: vi.fn(),
        resetResultsAutoAdvanceTracking: vi.fn(),
        stopResultsAutoAdvanceIfIneligible: vi.fn(() => false),
        clearBotTimeouts: vi.fn(),
        clearPendingBotGuesses: vi.fn(),
        deletePendingBotGuess: vi.fn(),
        scheduleBotSubmissions: vi.fn(),
        fastForwardPendingBots: vi.fn(),
        flushPendingBotGuesses: vi.fn(),
        areAllActiveHumansSubmitted: () => true,
      });

      return {
        state,
        orchestrator,
        showToast,
        broadcastHostRoom,
        syncScreenView,
        stopPhaseTimer,
        startSyncedPhaseTimer,
      };
    }

    it("autoBalanceAndContinue distributes active players across squads and starts next round without toast error", async () => {
      await constraintsLoader.load();
      const { state, orchestrator, showToast, broadcastHostRoom, syncScreenView } =
        makeOrchestratorFixture();

      expect(canStartTeamGame(state.room!).canStart).toBe(false);
      orchestrator.autoBalanceAndContinue();

      expect(canStartTeamGame(state.room!).canStart).toBe(true);
      expect(state.room?.phase).toBe("countdown");
      expect(state.room?.round).toBe(2);
      expect(showToast).not.toHaveBeenCalled();
      expect(broadcastHostRoom).toHaveBeenCalledWith({ immediateStorage: true });
      expect(syncScreenView).toHaveBeenCalled();
    });

    it("endMatchEarly transitions to podium with completed round scores preserved and broadcasts to all clients", () => {
      const { state, orchestrator, broadcastHostRoom, syncScreenView, stopPhaseTimer } =
        makeOrchestratorFixture();
      state.room!.isPaused = true;
      state.room!.roundRemainingMs = 8000;
      state.room!.roundTotalDurationMs = 15000;

      orchestrator.endMatchEarly();

      expect(stopPhaseTimer).toHaveBeenCalled();
      expect(state.room?.phase).toBe("podium");
      expect(state.room?.round).toBe(1);
      expect(state.room?.roundResults[1]).toHaveLength(1);
      expect(state.room?.players["host_TEAM"]?.score).toBe(120);
      expect(state.room?.isPaused).toBe(false);
      expect(state.room?.roundRemainingMs).toBe(0);
      expect(state.room?.roundTotalDurationMs).toBe(0);
      expect(broadcastHostRoom).toHaveBeenCalledWith({ immediateStorage: true });
      expect(syncScreenView).toHaveBeenCalled();
    });
  });
});
