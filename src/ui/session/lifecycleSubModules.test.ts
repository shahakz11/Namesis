import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDailyDateKey, getDailyPuzzleNumber } from "@/engine/dailyDate";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale } from "@/i18n";
import type { SavedSoloDailyCheckpoint } from "@/network/storage/checkpoints";
import { loadPlayerSession, savePlayerSession } from "@/network/storage/sessions";
import { getDailyCheckpointStorageKey, getSoloCheckpointStorageKey } from "@/network/storageKeys";
import { DEFAULT_GAME_SETTINGS, MAX_PLAYERS_PER_ROOM, type Player, type RoomState } from "@/types";
import { hostTransportBridgeLoader, hostTransportLoader } from "../loaders/screenLoaders";
import { SEAT_CLAIM_TIMEOUT_MS } from "../shell/urlAndTitle";
import { createClientSyncAndSeatClaim } from "./clientSyncAndSeatClaim";
import { createHostTransportFailover } from "./hostTransportFailover";
import { createLifecycleRuntimeState } from "./lifecycleRuntime";
import { createRoomExitController } from "./roomExit";
import { createSoloDailySession } from "./soloDailySession";
import { createInitialSessionState } from "./types";

function makePlayer(overrides: Partial<Player> & { id: string }): Player {
  return {
    nickname: overrides.id,
    avatarEmoji: "🦊",
    avatarColor: "indigo",
    score: 0,
    streak: 0,
    isHost: false,
    isBot: false,
    connected: true,
    joinedMidRound: false,
    validRounds: 0,
    firstPlaceCount: 0,
    bestRarityCount: null,
    ...overrides,
  };
}

function makeRoom(code = "ABCD", overrides: Partial<RoomState> = {}): RoomState {
  const base = createRoomState(code, { ...DEFAULT_GAME_SETTINGS });
  return {
    ...base,
    players: {
      [`host_${code}`]: makePlayer({ id: `host_${code}`, nickname: "Host", isHost: true }),
      p2: makePlayer({ id: "p2", nickname: "Alice" }),
    },
    ...overrides,
  };
}

describe("lifecycle domain sub-modules", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetI18nForTests();
    setLocale("en");
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    document.body.replaceChildren();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  describe("roomExit (room exit guards, history guard, and browser hooks)", () => {
    function makeRoomExitHarness() {
      const state = createInitialSessionState();
      const runtime = createLifecycleRuntimeState();
      const modalRoot = document.createElement("div");
      document.body.appendChild(modalRoot);
      const syncScreenView = vi.fn();
      const clearHostSessionAndCancel = vi.fn();
      const clearActiveSoloDailyCheckpoint = vi.fn();
      const flushPendingHostStorageSave = vi.fn();
      const persistSoloDailyCheckpointNow = vi.fn(() => true);
      const stopPhaseTimer = vi.fn();
      const setReconnectOverlayVisible = vi.fn();
      const syncHostStatusBanner = vi.fn();

      const controller = createRoomExitController({
        state,
        runtime,
        dom: { modalRoot },
        services: { isDisposed: () => false },
        profile: { updateUrlRoomParam: vi.fn() },
        home: { clearDeepLinkState: vi.fn(), setHomeJoinState: vi.fn() },
        modals: {
          closeActiveModal: vi.fn(),
          setActiveModal: vi.fn(),
          clearActiveModalState: vi.fn(),
          bumpModalGeneration: vi.fn(),
        },
        overlays: {
          getEffectiveRoomPeerStatus: () => "ready",
          syncHostStatusBanner,
          setReconnectOverlayVisible,
        },
        persistence: {
          cancelPendingHostStorageSave: vi.fn(),
          flushPendingHostStorageSave,
          clearHostSessionAndCancel,
          persistSoloDailyCheckpointNow,
          clearActiveSoloDailyCheckpoint,
          resetHostBatchPending: vi.fn(),
        },
        bots: { clearBotTimeouts: vi.fn(), clearPendingBotGuesses: vi.fn() },
        timer: {
          stopPhaseTimer,
          setRoundExtensionsUsed: vi.fn(),
          setResultsRevealCompletedToken: vi.fn(),
        },
        moderation: { clearKickBlocklist: vi.fn(), clearModalRefs: vi.fn() },
        rounds: { clearPodiumRecords: vi.fn() },
        router: { syncScreenView },
      });

      return {
        state,
        runtime,
        modalRoot,
        controller,
        syncScreenView,
        clearHostSessionAndCancel,
        clearActiveSoloDailyCheckpoint,
        flushPendingHostStorageSave,
        persistSoloDailyCheckpointNow,
        stopPhaseTimer,
        setReconnectOverlayVisible,
        syncHostStatusBanner,
      };
    }

    it("teardownTransports bumps runtime generations, clears timeouts, and disposes transports", () => {
      const { state, runtime, controller, stopPhaseTimer, setReconnectOverlayVisible } =
        makeRoomExitHarness();
      const hostDispose = vi.fn();
      const clientDispose = vi.fn();
      state.hostTransport = { dispose: hostDispose } as never;
      state.clientTransport = { dispose: clientDispose } as never;
      runtime.joinTimeoutHandle = window.setTimeout(() => {}, 5000);
      runtime.seatClaimTimeoutHandle = window.setTimeout(() => {}, 5000);

      controller.teardownTransports();

      expect(runtime.transportGeneration).toBe(1);
      expect(runtime.hostSessionGeneration).toBe(1);
      expect(state.roundStartGuardGeneration).toBe(1);
      expect(runtime.joinTimeoutHandle).toBeNull();
      expect(runtime.seatClaimTimeoutHandle).toBeNull();
      expect(hostDispose).toHaveBeenCalledTimes(1);
      expect(clientDispose).toHaveBeenCalledTimes(1);
      expect(state.hostTransport).toBeNull();
      expect(state.clientTransport).toBeNull();
      expect(stopPhaseTimer).toHaveBeenCalledTimes(1);
      expect(setReconnectOverlayVisible).toHaveBeenCalledWith(false);
    });

    it("exits immediately in solo lobby without confirmation modal, and opens modal during active round", () => {
      const { state, modalRoot, controller, clearActiveSoloDailyCheckpoint, syncScreenView } =
        makeRoomExitHarness();
      state.screen = "room";
      state.role = "host";
      state.isSoloSession = true;
      state.room = makeRoom("SOLO", { phase: "lobby" });

      controller.requestRoomExit();

      expect(clearActiveSoloDailyCheckpoint).toHaveBeenCalledTimes(1);
      expect(state.screen).toBe("home");
      expect(state.room).toBeNull();
      expect(syncScreenView).toHaveBeenCalledTimes(1);
      expect(modalRoot.querySelector("#modal-exit-confirm")).toBeNull();

      // Active input phase requires confirmation modal
      state.screen = "room";
      state.role = "host";
      state.isSoloSession = true;
      state.room = makeRoom("SOLO", { phase: "input" });
      controller.requestRoomExit();

      expect(modalRoot.querySelector("#modal-exit-confirm")).not.toBeNull();
      expect(state.screen).toBe("room");
    });

    it("initiates relay host handoff on exitRoomToHome when connected human guests exist", () => {
      const { state, controller, clearHostSessionAndCancel } = makeRoomExitHarness();
      const leaveRoom = vi.fn(() => Promise.resolve(true));
      state.screen = "room";
      state.role = "host";
      state.isSoloSession = false;
      state.room = makeRoom("HAND", { phase: "input" });
      state.hostTransport = { isRelayActive: true, leaveRoom, dispose: vi.fn() } as never;

      controller.exitRoomToHome();

      expect(leaveRoom).toHaveBeenCalledWith({ handoff: true });
      expect(clearHostSessionAndCancel).toHaveBeenCalledTimes(1);
      expect(state.screen).toBe("home");
    });

    it("guards beforeunload only during active match phases and persists solo checkpoints on pagehide", () => {
      const { state, controller, flushPendingHostStorageSave, persistSoloDailyCheckpointNow } =
        makeRoomExitHarness();
      state.screen = "room";
      state.isSoloSession = true;
      state.room = makeRoom("SAVE", { phase: "input" });

      const activeEv = { preventDefault: vi.fn() } as unknown as BeforeUnloadEvent;
      controller.handleBeforeUnload(activeEv);
      expect(flushPendingHostStorageSave).toHaveBeenCalledTimes(1);
      expect(persistSoloDailyCheckpointNow).toHaveBeenCalledTimes(1);
      expect(activeEv.preventDefault).toHaveBeenCalledTimes(1);

      state.room.phase = "lobby";
      const lobbyEv = { preventDefault: vi.fn() } as unknown as BeforeUnloadEvent;
      controller.handleBeforeUnload(lobbyEv);
      expect(lobbyEv.preventDefault).not.toHaveBeenCalled();

      controller.handlePageHide();
      expect(flushPendingHostStorageSave).toHaveBeenCalledTimes(3);
      expect(persistSoloDailyCheckpointNow).toHaveBeenCalledTimes(3);
    });

    it("re-pushes history guard and opens exit confirmation on popstate during active room", () => {
      const { state, modalRoot, controller } = makeRoomExitHarness();
      state.screen = "room";
      state.role = "player";
      state.room = makeRoom("POP1", { phase: "input" });
      controller.pushRoomHistoryGuard();
      expect(state.hasRoomHistoryGuard).toBe(true);

      controller.handlePopState();
      expect(modalRoot.querySelector("#modal-exit-confirm")).not.toBeNull();
    });

    it("reconnects host/client transports when connectivity returns online", () => {
      const { state, controller, syncHostStatusBanner } = makeRoomExitHarness();
      const hostReconnect = vi.fn();
      state.screen = "room";
      state.role = "host";
      state.isSoloSession = false;
      state.room = makeRoom("NET1", { phase: "lobby" });
      state.hostTransport = { reconnect: hostReconnect } as never;

      controller.handleConnectivityChange(false);
      expect(state.hostHadConnectionDrop).toBe(true);
      expect(hostReconnect).not.toHaveBeenCalled();

      controller.handleConnectivityChange(true);
      expect(hostReconnect).toHaveBeenCalledTimes(1);
      expect(syncHostStatusBanner).toHaveBeenCalledTimes(2);
    });
  });

  describe("hostTransportFailover (host failover, promotion, and manual transfer)", () => {
    function makeFailoverHarness() {
      const state = createInitialSessionState();
      const runtime = createLifecycleRuntimeState();
      const showToast = vi.fn();
      const leaveToHome = vi.fn();
      const teardownTransports = vi.fn();
      const joinExistingRoom = vi.fn();
      const broadcastHostRoom = vi.fn();
      const clearHostSessionAndCancel = vi.fn();
      const syncScreenView = vi.fn();
      const syncHeaderChrome = vi.fn();
      const finalizeRound = vi.fn(() => Promise.resolve());
      const startSyncedPhaseTimer = vi.fn();
      const scheduleBotSubmissions = vi.fn();

      const failover = createHostTransportFailover({
        state,
        runtime,
        services: {
          toastController: { showToast } as never,
          isDisposed: () => false,
          getActiveUiLocale: () => "en",
        },
        profile: {
          getPreferredNickname: () => "Host",
          getPreferredAvatar: () => ({ emoji: "🦊", color: "indigo" }),
        },
        chrome: { syncHeaderChrome },
        playCue: vi.fn(),
        database: { ensureHostDb: vi.fn(() => Promise.resolve({} as never)) },
        overlays: {
          getEffectiveRoomPeerStatus: () => "ready",
          isHostAlertStatus: (() => false) as never,
          syncHostStatusBanner: vi.fn(),
          dispatchHostReactionBurst: vi.fn(),
          setReconnectOverlayVisible: vi.fn(),
        },
        persistence: {
          persistHostSessionNow: vi.fn(),
          scheduleHostStorageSave: vi.fn(),
          clearHostSessionAndCancel,
          getHostBatchDepth: () => 0,
          setHostBatchDepth: vi.fn(),
          consumeHostBatchFlags: () => ({
            shouldPersistImmediately: false,
            shouldScheduleStorage: false,
            shouldPatchView: false,
          }),
          broadcastHostRoom,
        },
        bots: {
          isAllActiveSubmitted: () => false,
          scheduleBotSubmissions,
        },
        timer: {
          setRoundExtensionsUsed: vi.fn(),
          computeSyncedRemainingMs: () => 12_000,
          startSyncedPhaseTimer,
        },
        moderation: {
          clearKickBlocklist: vi.fn(),
          isPlayerBlockedFromRoom: () => false,
        },
        rounds: {
          clearPodiumRecords: vi.fn(),
          buildRankMap: () => new Map(),
          beginInputPhase: vi.fn(),
          recordHostSubmission: vi.fn(),
          finalizeRound,
          syncHostAfterPlayerDeparture: vi.fn(),
        },
        router: {
          syncScreenView,
          applyActiveRoomViewPatch: vi.fn(),
          patchActiveRoomView: vi.fn(),
        },
        leaveToHome,
        teardownTransports,
        joinExistingRoom,
      });

      return {
        state,
        runtime,
        failover,
        showToast,
        leaveToHome,
        teardownTransports,
        joinExistingRoom,
        broadcastHostRoom,
        clearHostSessionAndCancel,
        syncScreenView,
        syncHeaderChrome,
        finalizeRound,
        startSyncedPhaseTimer,
        scheduleBotSubmissions,
      };
    }

    it("detects relay failover active only for multiplayer host with active relay", () => {
      const { state, failover } = makeFailoverHarness();
      state.role = "host";
      state.isSoloSession = false;
      state.hostTransport = { isRelayActive: true } as never;
      expect(failover.isRelayFailoverActive()).toBe(true);

      state.isSoloSession = true;
      expect(failover.isRelayFailoverActive()).toBe(false);
    });

    it("handles host superseded via transport context by clearing session and leaving to home", () => {
      const { state, failover, clearHostSessionAndCancel, leaveToHome, showToast } =
        makeFailoverHarness();
      state.role = "host";
      state.isSoloSession = false;

      failover.createAppHostTransportContext().onHostSuperseded?.();

      expect(clearHostSessionAndCancel).toHaveBeenCalledTimes(1);
      expect(leaveToHome).toHaveBeenCalledTimes(1);
      expect(showToast).toHaveBeenCalledTimes(1);
    });

    it("promotes a guest to host on relay failover and restarts input phase timer", () => {
      const {
        state,
        failover,
        broadcastHostRoom,
        syncHeaderChrome,
        syncScreenView,
        startSyncedPhaseTimer,
        scheduleBotSubmissions,
        showToast,
      } = makeFailoverHarness();
      const promotedRoom = makeRoom("PROM", { phase: "input", round: 2, roundToken: 7 });
      const transportStart = vi.fn();

      vi.spyOn(hostTransportLoader, "get").mockReturnValue({
        createHostTransport: vi.fn(),
      } as never);
      vi.spyOn(hostTransportBridgeLoader, "get").mockReturnValue({
        hydratePromotedRoomState: () => ({
          room: promotedRoom,
          promotedNickname: "Alice",
          relayPlayerSenders: { p2: "sender-2" },
          playerReconnectTokens: { p2: "tok-2" },
        }),
        createAppHostTransportWithBridge: () => ({
          start: transportStart,
          dispose: vi.fn(),
        }),
      } as never);

      const clientDispose = vi.fn();
      state.screen = "room";
      state.role = "player";
      state.room = makeRoom("PROM", { phase: "input", round: 2 });
      state.clientTransport = { dispose: clientDispose } as never;

      failover.handleHostPromotion({
        roomCode: "PROM",
        hostToken: "host-tok-123",
        promotedPlayerId: "p2",
        roomState: promotedRoom,
        relayPlayerSenders: { p2: "sender-2" },
        playerReconnectTokens: { p2: "tok-2" },
      } as never);

      expect(clientDispose).toHaveBeenCalledTimes(1);
      expect(state.role).toBe("host");
      expect(state.localPlayerId).toBe("p2");
      expect(state.hostNickname).toBe("Alice");
      expect(transportStart).toHaveBeenCalledWith(
        "PROM",
        "host-tok-123",
        { p2: "sender-2" },
        { p2: "tok-2" },
      );
      expect(broadcastHostRoom).toHaveBeenCalledWith({ immediateStorage: true });
      expect(syncHeaderChrome).toHaveBeenCalled();
      expect(syncScreenView).toHaveBeenCalled();
      expect(startSyncedPhaseTimer).toHaveBeenCalledWith("input", 12_000, expect.any(Number), 7);
      expect(scheduleBotSubmissions).toHaveBeenCalledWith(7, expect.any(Number));
      expect(showToast).toHaveBeenCalled();
    });

    it("transfers host manually and rejoins room with demoted credentials", async () => {
      const {
        state,
        failover,
        clearHostSessionAndCancel,
        teardownTransports,
        joinExistingRoom,
        showToast,
      } = makeFailoverHarness();
      state.role = "host";
      state.isSoloSession = false;
      state.hostNickname = "OldHost";
      state.room = makeRoom("XFER", { phase: "lobby" });
      state.room.settings.hostPlays = true;
      state.hostTransport = {
        transferHost: vi.fn(() =>
          Promise.resolve({
            ok: true,
            demotedPlayerId: "demoted_1",
            demotedReconnectToken: "rejoin-tok-1234567890",
          }),
        ),
      } as never;

      failover.handleManualHostTransfer("p2");
      await Promise.resolve();

      expect(clearHostSessionAndCancel).toHaveBeenCalledTimes(1);
      expect(teardownTransports).toHaveBeenCalledTimes(1);
      expect(state.room).toBeNull();
      expect(joinExistingRoom).toHaveBeenCalledWith(
        "XFER",
        "OldHost",
        { emoji: "🦊", color: "indigo" },
        {
          asSpectator: false,
          rejoinPlayerId: "demoted_1",
          rejoinReconnectToken: "rejoin-tok-1234567890",
        },
      );
      expect(showToast).toHaveBeenCalled();
    });
  });

  describe("clientSyncAndSeatClaim (incoming room sync and spectator seat claiming)", () => {
    function makeClientSyncHarness() {
      const state = createInitialSessionState();
      const runtime = createLifecycleRuntimeState();
      const showToast = vi.fn();
      const syncScreenView = vi.fn();
      const patchActiveRoomView = vi.fn();
      const syncHeaderChrome = vi.fn();
      const playCue = vi.fn();

      const clientSync = createClientSyncAndSeatClaim({
        state,
        runtime,
        services: {
          connectivity: { isOffline: () => false } as never,
          sound: { unlock: vi.fn() } as never,
          toastController: { showToast } as never,
          isDisposed: () => false,
          getActiveUiLocale: () => "en",
        },
        profile: {
          getPreferredAvatar: () => ({ emoji: "🦊", color: "indigo" }),
          setPreferredAvatar: vi.fn(),
          getPreferredNickname: () => "Dana",
          setPreferredNickname: vi.fn(),
          prefetchDeferredEnglishIfNeeded: vi.fn(),
          updateUrlRoomParam: vi.fn(),
        },
        home: {
          clearDeepLinkState: vi.fn(),
          clearHomeDeepLink: vi.fn(),
          clearHomeResumeSession: vi.fn(),
          setHomeOffline: vi.fn(),
          getIsJoining: () => false,
          setHomeJoinState: vi.fn(),
          updateHomeJoinStatus: vi.fn(),
        },
        chrome: { syncHeaderChrome },
        playCue,
        overlays: {
          getEffectiveRoomPeerStatus: () => "ready",
          pushReactionBurst: vi.fn(),
          setReconnectOverlayVisible: vi.fn(),
          syncReconnectOverlay: vi.fn(),
        },
        persistence: { patchCurrentPlayerSession: vi.fn() },
        timer: {
          stopPhaseTimer: vi.fn(),
          getInputTotalDurationMs: () => 30_000,
          computeSyncedRemainingMs: () => 25_000,
          startSyncedPhaseTimer: vi.fn(),
          freezePausedInputTimer: vi.fn(),
          syncIncomingResultsTimer: vi.fn(),
          syncIncomingCountdownDrift: vi.fn(),
          syncIncomingInputDrift: vi.fn(),
        },
        moderation: { getHideRoomCode: () => false },
        rounds: { buildRankMap: () => new Map() },
        router: { syncScreenView, patchActiveRoomView },
        teardownTransports: vi.fn(),
        leaveToHome: vi.fn(),
        handleHostPromotion: vi.fn(),
      });

      return {
        state,
        runtime,
        clientSync,
        showToast,
        syncScreenView,
        patchActiveRoomView,
        syncHeaderChrome,
        playCue,
      };
    }

    it("rejects stale room versions and promotes spectator to player on incoming room sync", () => {
      const { state, clientSync, syncScreenView, syncHeaderChrome, showToast } =
        makeClientSyncHarness();
      const initialRoom = makeRoom("SYNC", { phase: "lobby", version: 5 });
      initialRoom.spectators = {
        spec_1: { id: "spec_1", nickname: "Dana", connected: true, joinedAt: 1 },
      };
      state.room = initialRoom;
      state.screen = "room";
      state.role = "spectator";
      state.localPlayerId = "spec_1";

      // Stale version is ignored
      clientSync.applyIncomingRoomSync({ ...initialRoom, version: 4 });
      expect(syncScreenView).not.toHaveBeenCalled();

      savePlayerSession({
        playerId: "spec_1",
        roomCode: "SYNC",
        nickname: "Dana",
        role: "spectator",
        reconnectToken: "tok-spec-1234567890",
        savedAt: Date.now(),
      });

      // Spectator promoted to player in next version
      const promotedRoom: RoomState = {
        ...initialRoom,
        version: 6,
        spectators: {},
        players: {
          ...initialRoom.players,
          spec_1: makePlayer({ id: "spec_1", nickname: "Dana" }),
        },
      };
      clientSync.applyIncomingRoomSync(promotedRoom);

      expect(state.role).toBe("player");
      expect(syncHeaderChrome).toHaveBeenCalledTimes(1);
      expect(syncScreenView).toHaveBeenCalledTimes(1);
      expect(showToast).toHaveBeenCalledTimes(1);
      expect(loadPlayerSession()?.role).toBe("player");
    });

    it("claims open seat with timeout recovery and blocks locked or full rooms", () => {
      const { state, runtime, clientSync, showToast } = makeClientSyncHarness();
      const claimSeat = vi.fn(() => true);
      const resetClaimPending = vi.fn();
      state.screen = "room";
      state.role = "spectator";
      state.localPlayerId = "spec_1";
      state.room = makeRoom("CLM1", { phase: "lobby", isLocked: true });
      state.room.spectators = {
        spec_1: { id: "spec_1", nickname: "Dana", connected: true, joinedAt: 1 },
      };
      state.clientTransport = { claimSeat } as never;
      state.mountedView = {
        key: "room:CLM1:lobby:0:spectator:party",
        screen: "room",
        phase: "lobby",
        round: 0,
        lobby: { resetClaimPending } as never,
      };

      // Blocked when room is locked
      expect(clientSync.claimOpenSeat("Dana")).toBe(false);
      expect(claimSeat).not.toHaveBeenCalled();

      // Blocked when room is full
      state.room.isLocked = false;
      for (let i = 0; i < MAX_PLAYERS_PER_ROOM; i += 1) {
        state.room.players[`fill_${i}`] = makePlayer({ id: `fill_${i}` });
      }
      expect(clientSync.claimOpenSeat("Dana")).toBe(false);

      // Succeeds when room has open seat, then resets pending on timeout
      state.room = makeRoom("CLM1", { phase: "lobby", isLocked: false });
      state.room.spectators = {
        spec_1: { id: "spec_1", nickname: "Dana", connected: true, joinedAt: 1 },
      };
      expect(clientSync.claimOpenSeat("Dana")).toBe(true);
      expect(claimSeat).toHaveBeenCalledWith("Dana", { emoji: "🦊", color: "indigo" });
      expect(runtime.seatClaimTimeoutHandle).not.toBeNull();

      vi.advanceTimersByTime(SEAT_CLAIM_TIMEOUT_MS);
      expect(runtime.seatClaimTimeoutHandle).toBeNull();
      expect(resetClaimPending).toHaveBeenCalledTimes(1);
      expect(showToast).toHaveBeenCalledTimes(1);
    });
  });

  describe("soloDailySession (checkpoint restore and daily/solo deep links)", () => {
    function makeSoloDailyHarness() {
      const state = createInitialSessionState();
      const runtime = createLifecycleRuntimeState();
      const modalRoot = document.createElement("div");
      document.body.appendChild(modalRoot);
      const showToast = vi.fn();
      const createHostSession = vi.fn();
      const syncScreenView = vi.fn();
      const persistSoloDailyCheckpointNow = vi.fn(() => true);
      const scheduleBotSubmissions = vi.fn();
      const finalizeRound = vi.fn(() => Promise.resolve());
      const clearPendingDailyChallenge = vi.fn();
      const clearPendingSoloChallenge = vi.fn();
      const clearUrlDailyParams = vi.fn();
      const openTodayDailySummaryModal = vi.fn();

      const soloDaily = createSoloDailySession({
        state,
        runtime,
        dom: { modalRoot },
        services: {
          connectivity: { isOffline: () => false } as never,
          sound: { unlock: vi.fn() } as never,
          toastController: { showToast } as never,
          isDisposed: () => false,
        },
        profile: {
          setSelectedHomeCountry: vi.fn(),
          clearPendingDailyChallenge,
          clearPendingSoloChallenge,
          prefetchDeferredEnglishIfNeeded: vi.fn(),
          clearUrlDailyParams,
        },
        modals: { openTodayDailySummaryModal },
        database: {
          getSyncDb: () => ({}) as never,
          ensureHostDb: vi.fn(() => Promise.resolve({} as never)),
          getNamesDbLoadErrToast: () => "db-err",
        },
        persistence: { persistSoloDailyCheckpointNow },
        bots: { scheduleBotSubmissions },
        timer: {
          setRoundExtensionsUsed: vi.fn(),
          startSyncedPhaseTimer: vi.fn(),
        },
        moderation: { clearKickBlocklist: vi.fn() },
        rounds: {
          clearPodiumRecords: vi.fn(),
          buildRankMap: () => new Map(),
          finalizeRound,
        },
        router: {
          syncScreenView,
          showSessionLoadRecovery: vi.fn(),
        },
        teardownTransports: vi.fn(),
        leaveToHome: vi.fn(),
        createHostSession,
      });

      return {
        state,
        runtime,
        modalRoot,
        soloDaily,
        showToast,
        createHostSession,
        syncScreenView,
        persistSoloDailyCheckpointNow,
        scheduleBotSubmissions,
        finalizeRound,
        clearPendingDailyChallenge,
        clearPendingSoloChallenge,
        clearUrlDailyParams,
      };
    }

    it("restores timed solo input checkpoint in paused state so background time never expires the round", async () => {
      const {
        state,
        soloDaily,
        persistSoloDailyCheckpointNow,
        syncScreenView,
        scheduleBotSubmissions,
      } = makeSoloDailyHarness();
      const savedRoom = makeRoom("CKP1", {
        phase: "input",
        round: 2,
        roundToken: 4,
        roundTotalDurationMs: 30_000,
        roundRemainingMs: 14_500,
      });
      const checkpoint: SavedSoloDailyCheckpoint = {
        version: 1,
        kind: "solo",
        country: "IL",
        savedAt: Date.now(),
        room: savedRoom,
        localPlayerId: "host_CKP1",
        hostNickname: "SoloPlayer",
        roundRemainingMs: 14_500,
        completedRoundOutcomes: [],
      };

      soloDaily.resumeSoloDailyCheckpoint(checkpoint);
      await vi.waitFor(() => {
        expect(syncScreenView).toHaveBeenCalledTimes(1);
      });

      expect(state.isSoloSession).toBe(true);
      expect(state.room?.isPaused).toBe(true);
      expect(state.room?.roundRemainingMs).toBe(14_500);
      expect(state.room?.roundEndsAt).toBeNull();
      expect(persistSoloDailyCheckpointNow).toHaveBeenCalledTimes(1);
      expect(scheduleBotSubmissions).toHaveBeenCalledWith(4, expect.any(Number));
    });

    it("rejects future daily deep links and launches valid daily challenges", () => {
      const {
        soloDaily,
        showToast,
        createHostSession,
        clearPendingDailyChallenge,
        clearUrlDailyParams,
      } = makeSoloDailyHarness();

      soloDaily.acceptDailyChallenge({
        dateKey: "2099-01-01",
        country: "IL",
        challengerScore: 250,
      } as never);

      expect(clearPendingDailyChallenge).toHaveBeenCalledTimes(1);
      expect(clearUrlDailyParams).toHaveBeenCalledTimes(1);
      expect(showToast).toHaveBeenCalledTimes(1);
      expect(createHostSession).not.toHaveBeenCalled();

      const today = getDailyDateKey(undefined, "IL");
      soloDaily.acceptDailyChallenge({
        dateKey: today,
        country: "IL",
        challengerScore: 300,
      } as never);

      expect(createHostSession).toHaveBeenCalledWith({
        soloMode: true,
        dailyChallenge: {
          dateKey: today,
          puzzleNumber: getDailyPuzzleNumber(today),
          country: "IL",
          challenger: expect.objectContaining({ dateKey: today }),
        },
      });
    });

    it("opens overwrite confirmation when accepting a solo challenge while another solo checkpoint exists", () => {
      const { modalRoot, soloDaily, createHostSession } = makeSoloDailyHarness();
      const existingRoom = makeRoom("OLD1", { phase: "input", round: 2 });
      const existingSoloCheckpoint: SavedSoloDailyCheckpoint = {
        version: 1,
        kind: "solo",
        country: "IL",
        savedAt: Date.now(),
        room: existingRoom,
        localPlayerId: "host_OLD1",
        hostNickname: "Player",
        roundRemainingMs: 12_000,
        completedRoundOutcomes: [],
        soloChallenge: {
          seed: "OLDSEED1",
          country: "IL",
          roundsCount: 5,
          constraintMode: "classic",
          constraints: ["none", "none", "none", "none", "none"],
        },
      };
      localStorage.setItem(
        getSoloCheckpointStorageKey("IL"),
        JSON.stringify(existingSoloCheckpoint),
      );

      soloDaily.acceptSoloChallenge({
        seed: "NEWSEED2",
        country: "IL",
        roundsCount: 5,
        constraintMode: "classic",
        challengerScore: 400,
      } as never);

      expect(createHostSession).not.toHaveBeenCalled();
      expect(modalRoot.querySelector("dialog")).not.toBeNull();
    });

    it("starts a fresh daily session when no completed result or conflicting checkpoint exists", () => {
      const { soloDaily, createHostSession } = makeSoloDailyHarness();
      const today = getDailyDateKey(undefined, "IL");

      soloDaily.startDailyChallengeSession("IL", today);

      expect(createHostSession).toHaveBeenCalledWith({
        soloMode: true,
        dailyChallenge: {
          dateKey: today,
          puzzleNumber: getDailyPuzzleNumber(today),
          country: "IL",
        },
      });
    });

    it("opens daily overwrite confirmation when starting today's daily with a different saved daily checkpoint", () => {
      const { modalRoot, soloDaily, createHostSession } = makeSoloDailyHarness();
      const today = getDailyDateKey(undefined, "IL");
      const otherDate = today === "2026-06-01" ? "2026-06-02" : "2026-06-01";
      const existingDailyCheckpoint: SavedSoloDailyCheckpoint = {
        version: 1,
        kind: "daily",
        country: "IL",
        savedAt: Date.now(),
        room: makeRoom("DLY1", { phase: "input", round: 2 }),
        localPlayerId: "host_DLY1",
        hostNickname: "Player",
        roundRemainingMs: 10_000,
        completedRoundOutcomes: [],
        dailyChallenge: {
          dateKey: otherDate,
          puzzleNumber: getDailyPuzzleNumber(otherDate),
          country: "IL",
          isArchive: true,
          constraints: ["none", "none", "none", "none", "none"],
        },
      };
      localStorage.setItem(
        getDailyCheckpointStorageKey("IL"),
        JSON.stringify(existingDailyCheckpoint),
      );

      soloDaily.startDailyChallengeSession("IL", today);

      expect(createHostSession).not.toHaveBeenCalled();
      expect(modalRoot.querySelector("dialog")).not.toBeNull();
    });
  });
});
