import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { setLocale } from "@/i18n";
import type { AudioCue, Player, RoomState } from "@/types";

const triggerConfettiMock = vi.hoisted(() => vi.fn());

vi.mock("../confetti", () => ({
  triggerConfetti: triggerConfettiMock,
}));

vi.mock("../screens/results", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../screens/results")>();
  return {
    ...actual,
    createResultsScreen: vi.fn(actual.createResultsScreen),
  };
});

vi.mock("../screens/podium", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../screens/podium")>();
  return {
    ...actual,
    createPodiumScreen: vi.fn(actual.createPodiumScreen),
  };
});

import * as podiumMod from "../screens/podium";
import * as resultsMod from "../screens/results";
import { createScreenRouter } from "./screenRouter";
import { createInitialSessionState } from "./types";

function makePlayer(overrides: Partial<Player> & { id: string }): Player {
  return {
    nickname: overrides.id,
    isHost: false,
    isBot: false,
    connected: true,
    score: 100,
    streak: 0,
    validRounds: 1,
    firstPlaceCount: 0,
    bestRarityCount: null,
    joinedMidRound: false,
    ...overrides,
  };
}

function makeRoom(code: string, phase: RoomState["phase"], round: number): RoomState {
  const room = createRoomState(code);
  room.phase = phase;
  room.round = round;
  room.settings.roundsCount = 5;
  room.players.host_1 = makePlayer({ id: "host_1", nickname: "Host", isHost: true, score: 120 });
  room.players.p_2 = makePlayer({ id: "p_2", nickname: "Noa", score: 140 });
  room.spectators = {
    spec_1: { id: "spec_1", nickname: "Dana", connected: true, joinedAt: 10 },
  };
  room.roundResults[round] = [
    {
      playerId: "host_1",
      nickname: "Host",
      submittedName: "דניאל",
      canonicalName: "דניאל",
      status: "valid",
      count: 500,
      rarityPct: 60,
      rank: 2,
      basePoints: 60,
      rarityBonus: 0,
      points: 60,
      rarityTier: "rare",
      source: "local_db",
    },
    {
      playerId: "p_2",
      nickname: "Noa",
      submittedName: "תמר",
      canonicalName: "תמר",
      status: "valid",
      count: 120,
      rarityPct: 88,
      rank: 1,
      basePoints: 100,
      rarityBonus: 0,
      points: 100,
      rarityTier: "rare",
      source: "local_db",
    },
  ];
  return room;
}

function createRouterHarness() {
  const state = createInitialSessionState();
  const playCue = vi.fn<(cue: AudioCue, stepIndex?: number) => void>();
  const screenMount = document.createElement("div");
  document.body.appendChild(screenMount);

  const dummyEl = () => document.createElement("div");
  const dummyBtn = () => document.createElement("button");
  const dummySpan = () => document.createElement("span");

  const router = createScreenRouter({
    state,
    dom: {
      root: dummyEl(),
      auroraLayer: dummyEl(),
      screenMount,
      toastRegion: dummyEl(),
      modalRoot: dummyEl(),
      headerRoomPill: dummyBtn(),
      headerRoomCodeLabel: dummySpan(),
      headerLockBtn: dummyBtn(),
      headerSpectatorPill: dummySpan(),
      headerSpectatorCountLabel: dummySpan(),
      headerBlockedPlayersBtn: dummyBtn(),
      headerBlockedPlayersLabel: dummySpan(),
    },
    services: {
      toastController: {
        showToast: vi.fn(),
        syncBottomOffset: vi.fn(),
        getActiveTag: () => null,
        dismiss: vi.fn(),
        handleScreenUnmount: vi.fn(),
      } as never,
      connectivity: { isOnline: () => true, subscribe: () => () => {}, dispose: vi.fn() } as never,
      sound: {
        play: vi.fn(),
        unlock: vi.fn(),
        setMusicPhase: vi.fn(),
        stopMusic: vi.fn(),
      } as never,
      pwaInstall: {
        getState: () => ({ mode: "hidden", canShowPodiumPrompt: false }),
      } as never,
      swUpdate: { setScreenPhase: vi.fn() } as never,
      reloadPage: vi.fn(),
      publicBaseUrl: "https://namesis.app",
      isDisposed: () => false,
      getActiveUiLocale: () => "en",
      isSingleKeyShortcutsEnabled: () => false,
    },
    profile: {
      setSelectedHomeCountry: vi.fn(),
      getPreferredAvatar: () => ({ emoji: "🦊", color: "indigo" }),
      setPreferredAvatar: vi.fn(),
      setPreferredNickname: vi.fn(),
      updateUrlCountryParam: vi.fn(),
      updateUrlRoomParam: vi.fn(),
    },
    home: {
      isLocaleRerender: () => false,
      hasMountedHomeView: () => false,
      unmountHomeView: vi.fn(),
      showHomeScreen: vi.fn(),
    },
    chrome: {
      focusMountedScreen: vi.fn(),
      resetWindowScroll: vi.fn(),
      syncHeaderChrome: vi.fn(),
      syncHeaderStatusStrip: vi.fn(),
      syncDocumentTitle: vi.fn(),
      syncUpdateToastVisibility: vi.fn(),
      syncShortcutsChrome: vi.fn(),
      handleInstallAction: vi.fn(),
    },
    modals: {
      getActiveModal: () => null,
      openDailyHubModalForCountry: vi.fn(),
      openStatsBackupModal: vi.fn(),
    },
    playCue,
    ensureHostDb: vi.fn(),
    getNamesDbLoadErrToast: () => "err",
    relocalizeDefaultNickname: () => null,
    syncStoredPlayerNicknames: vi.fn(),
    relocalizeHostBots: () => false,
    getEffectiveRoomPeerStatus: () => "idle",
    handleHostReconnect: vi.fn(),
    syncHostStatusBanner: vi.fn(),
    sendLocalReaction: vi.fn(),
    clearReactionOverlay: vi.fn(),
    hasReconnectOverlay: () => false,
    rerenderReconnectOverlayForLocale: vi.fn(),
    isInHostBatch: () => false,
    markHostBatchViewPatch: vi.fn(),
    broadcastHostRoom: vi.fn(),
    patchCurrentPlayerSession: vi.fn(),
    addBotsToRoom: vi.fn(),
    flushPendingBotGuesses: vi.fn(),
    hasActivePhaseTimer: () => false,
    getRoundExtensionsUsed: () => 0,
    getResultsRevealCompletedToken: () => -1,
    setResultsRevealCompletedToken: vi.fn(),
    getResultsAutoAdvancePauseReason: () => null,
    computeCurrentRemainingMs: () => 0,
    getInputTotalDurationMs: () => 30_000,
    canAutoAdvanceFromResults: () => false,
    togglePauseRound: vi.fn(),
    extendRoundTimer: vi.fn(),
    startResultsAutoAdvanceIfEligible: vi.fn(),
    pauseResultsAutoAdvance: vi.fn(),
    clearResultsAutoAdvanceKickPauseReason: vi.fn(),
    togglePauseResultsAutoAdvance: vi.fn(),
    extendResultsAutoAdvance: vi.fn(),
    getHideRoomCode: () => false,
    getActiveBlockedPlayers: () => [],
    syncBlockedPlayersChrome: vi.fn(),
    unblockPlayerFromRoom: () => false,
    unblockAllPlayersFromRoom: vi.fn(),
    toggleRoomLock: vi.fn(),
    toggleHideRoomCode: vi.fn(),
    kickPlayerFromRoom: vi.fn(),
    closeInviteModalIfInLobby: vi.fn(),
    updateInviteModalSpectators: vi.fn(),
    ensureHostPlayer: vi.fn(),
    startRound: vi.fn(),
    recordHostSubmission: vi.fn(),
    finalizeRound: vi.fn(),
    retryFinalizeRound: vi.fn(),
    skipFailedRound: vi.fn(),
    advanceFromResults: vi.fn(),
    restartSameRoom: vi.fn(),
    clearSeatClaimTimeout: vi.fn(),
    pushRoomHistoryGuard: vi.fn(),
    isRelayFailoverActive: () => false,
    leaveToHome: vi.fn(),
    exitRoomToHome: vi.fn(),
    requestRoomExit: vi.fn(),
    handleManualHostTransfer: vi.fn(),
    claimOpenSeat: vi.fn(() => true),
    createHostSession: vi.fn(),
    startDailyChallengeSession: vi.fn(),
  });

  return { state, router, playCue, screenMount };
}

describe("screenRouter seat-claim remount replay suppression", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    setLocale("en");
    triggerConfettiMock.mockClear();
    vi.mocked(resultsMod.createResultsScreen).mockClear();
    vi.mocked(podiumMod.createPodiumScreen).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it("passes skipReveal: true on same-room, same-phase, same-round spectator -> player remount on Results and suppresses reveal_step audio", () => {
    const { state, router, playCue, screenMount } = createRouterHarness();
    const room = makeRoom("CLM01", "results", 2);

    // 1. Initial entry into Results as spectator: skipReveal must be false
    state.screen = "room";
    state.role = "spectator";
    state.localPlayerId = "spec_1";
    state.room = room;
    router.syncScreenView();

    expect(resultsMod.createResultsScreen).toHaveBeenCalledTimes(1);
    expect(vi.mocked(resultsMod.createResultsScreen).mock.calls[0]?.[5]?.skipReveal).toBe(false);

    // Advance timers so initial reveal finishes
    vi.advanceTimersByTime(3000);
    playCue.mockClear();

    // 2. Spectator claims seat -> promoted to player in same room/phase/round
    state.role = "player";
    state.room = {
      ...room,
      spectators: {},
      players: {
        ...room.players,
        spec_1: makePlayer({ id: "spec_1", nickname: "Dana", joinedMidRound: true }),
      },
    };
    router.syncScreenView();

    expect(resultsMod.createResultsScreen).toHaveBeenCalledTimes(2);
    expect(vi.mocked(resultsMod.createResultsScreen).mock.calls[1]?.[5]?.skipReveal).toBe(true);
    expect(screenMount.querySelector("#spectator-open-seat-banner")).toBeNull();

    // Advance timers and verify zero reveal_step audio cues were replayed
    vi.advanceTimersByTime(3000);
    const replayedRevealCues = playCue.mock.calls.filter(([cue]) => cue === "reveal_step");
    expect(replayedRevealCues).toHaveLength(0);

    router.unmountCurrentView();
  });

  it("passes suppressCelebration: true on same-room, same-phase, same-round spectator -> player remount on Podium and suppresses fanfare and confetti", () => {
    const { state, router, playCue, screenMount } = createRouterHarness();
    const room = makeRoom("CLM02", "podium", 5);

    // 1. Initial entry into Podium as spectator: suppressCelebration must be false
    state.screen = "room";
    state.role = "spectator";
    state.localPlayerId = "spec_1";
    state.room = room;
    router.syncScreenView();

    expect(podiumMod.createPodiumScreen).toHaveBeenCalledTimes(1);
    expect(vi.mocked(podiumMod.createPodiumScreen).mock.calls[0]?.[5]?.suppressCelebration).toBe(
      false,
    );
    expect(playCue).toHaveBeenCalledWith("podium_fanfare");
    expect(triggerConfettiMock).toHaveBeenCalledWith("podium");

    playCue.mockClear();
    triggerConfettiMock.mockClear();

    // 2. Spectator claims seat -> promoted to player on Podium
    state.role = "player";
    state.room = {
      ...room,
      spectators: {},
      players: {
        ...room.players,
        spec_1: makePlayer({ id: "spec_1", nickname: "Dana", joinedMidRound: false }),
      },
    };
    router.syncScreenView();

    expect(podiumMod.createPodiumScreen).toHaveBeenCalledTimes(2);
    expect(vi.mocked(podiumMod.createPodiumScreen).mock.calls[1]?.[5]?.suppressCelebration).toBe(
      true,
    );
    expect(playCue).not.toHaveBeenCalledWith("podium_fanfare");
    expect(triggerConfettiMock).not.toHaveBeenCalled();
    expect(screenMount.querySelector("#spectator-open-seat-banner")).toBeNull();
    expect(screenMount.querySelector("#btn-podium-ready")).not.toBeNull();

    router.unmountCurrentView();
  });

  it("keeps skipReveal and suppressCelebration false on normal phase entry, round change, and room switch", () => {
    const { state, router } = createRouterHarness();

    // Normal phase entry: input (spectator) -> results (player)
    state.screen = "room";
    state.role = "spectator";
    state.localPlayerId = "spec_1";
    state.room = makeRoom("NORM1", "input", 1);
    router.syncScreenView();

    state.role = "player";
    state.room = makeRoom("NORM1", "results", 1);
    router.syncScreenView();
    expect(vi.mocked(resultsMod.createResultsScreen).mock.calls[0]?.[5]?.skipReveal).toBe(false);

    // Round change: results round 1 (spectator) -> results round 2 (player)
    state.role = "spectator";
    state.room = makeRoom("NORM1", "results", 1);
    router.syncScreenView();
    state.role = "player";
    state.room = makeRoom("NORM1", "results", 2);
    router.syncScreenView();
    expect(vi.mocked(resultsMod.createResultsScreen).mock.calls[2]?.[5]?.skipReveal).toBe(false);

    // Room switch: results round 2 in NORM1 (spectator) -> results round 2 in NORM2 (player)
    state.role = "spectator";
    state.room = makeRoom("NORM1", "results", 2);
    router.syncScreenView();
    state.role = "player";
    state.room = makeRoom("NORM2", "results", 2);
    router.syncScreenView();
    expect(vi.mocked(resultsMod.createResultsScreen).mock.calls[4]?.[5]?.skipReveal).toBe(false);

    // Normal phase entry into Podium: results (spectator) -> podium (player)
    state.role = "spectator";
    state.room = makeRoom("NORM2", "results", 5);
    router.syncScreenView();
    state.role = "player";
    state.room = makeRoom("NORM2", "podium", 5);
    router.syncScreenView();
    expect(vi.mocked(podiumMod.createPodiumScreen).mock.calls[0]?.[5]?.suppressCelebration).toBe(
      false,
    );

    router.unmountCurrentView();
  });
});
