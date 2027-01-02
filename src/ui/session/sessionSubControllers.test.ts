import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale } from "@/i18n";
import { getSoloCheckpointStorageKey, SOLO_CHECKPOINT_STORAGE_KEY } from "@/network/storageKeys";
import { DEFAULT_GAME_SETTINGS, type RoomState } from "@/types";
import { matchRecorderLoader } from "../loaders/engineLoaders";
import {
  isInvalidReconnectTokenReason,
  localizeKickReason,
  localizeWireError,
  resolveHomeErrorMessage,
} from "./errorMessages";
import { createModerationController } from "./moderationController";
import { createPhaseTimer } from "./phaseTimer";
import { createSessionPersistence } from "./sessionPersistence";
import {
  type AppShellContext,
  countActivePlayers,
  createInitialSessionState,
  didCoreMatchRulesChange,
  HOST_STORAGE_DEBOUNCE_MS,
  isReactionPhase,
  KICK_BLOCKLIST_TTL_MS,
  sliceAppShellContext,
} from "./types";

function makeRoom(overrides: Partial<RoomState> = {}): RoomState {
  const base = createRoomState("ABCD", { ...DEFAULT_GAME_SETTINGS });
  return {
    ...base,
    players: {
      host_ABCD: {
        id: "host_ABCD",
        nickname: "Host",
        avatarEmoji: "🦊",
        avatarColor: "indigo",
        score: 0,
        streak: 0,
        isHost: true,
        isBot: false,
        connected: true,
        joinedMidRound: false,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      },
      p2: {
        id: "p2",
        nickname: "Alice",
        avatarEmoji: "🐼",
        avatarColor: "emerald",
        score: 0,
        streak: 0,
        isHost: false,
        isBot: false,
        connected: true,
        joinedMidRound: false,
        validRounds: 0,
        firstPlaceCount: 0,
        bestRarityCount: null,
      },
    },
    ...overrides,
  };
}

describe("session sub-controllers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetI18nForTests();
    setLocale("en");
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("errorMessages", () => {
    it("detects invalid reconnect token reasons from reasonCode and reason text", () => {
      expect(isInvalidReconnectTokenReason({ reasonCode: "INVALID_REJOIN" })).toBe(true);
      expect(isInvalidReconnectTokenReason({ reason: "Invalid reconnect token" })).toBe(true);
      expect(isInvalidReconnectTokenReason({ reasonCode: "ROOM_FULL" })).toBe(false);
    });

    it("resolves home error descriptors across i18n, joinReject, and wireError kinds", () => {
      expect(resolveHomeErrorMessage(null)).toBe("");
      expect(resolveHomeErrorMessage({ kind: "i18n", key: "we.JOIN_REJECTED" })).toBeTruthy();
      expect(
        resolveHomeErrorMessage({
          kind: "joinReject",
          ack: { reasonCode: "ROOM_FULL", canSpectate: true },
        }),
      ).toBeTruthy();
      expect(
        resolveHomeErrorMessage({
          kind: "joinReject",
          ack: { reason: "Custom reject message" },
        }),
      ).toBe("Custom reject message");
      expect(
        resolveHomeErrorMessage({
          kind: "wireError",
          code: "UNSUPPORTED",
          message: "fallback",
        }),
      ).toBeTruthy();
    });

    it("localizes kick reasons and unknown wire errors with fallback", () => {
      expect(localizeKickReason(undefined, "HOST_KICKED")).toBeTruthy();
      expect(localizeKickReason("Manual reason")).toBe("Manual reason");
      expect(localizeWireError("UNKNOWN_CODE", "Fallback msg", "room")).toBe("Fallback msg");
    });
  });

  describe("types helpers & shell context slicing", () => {
    it("slices AppShellContext into 6 grouped sub-interfaces", () => {
      const dummyEl = document.createElement("div");
      const dummyBtn = document.createElement("button");
      const dummySpan = document.createElement("span");
      const noop = () => {};
      const shell = {
        root: dummyEl,
        auroraLayer: dummyEl,
        screenMount: dummyEl,
        toastRegion: dummyEl,
        modalRoot: dummyEl,
        headerRoomPill: dummyBtn,
        headerRoomCodeLabel: dummySpan,
        headerLockBtn: dummyBtn,
        headerSpectatorPill: dummySpan,
        headerSpectatorCountLabel: dummySpan,
        headerBlockedPlayersBtn: dummyBtn,
        headerBlockedPlayersLabel: dummySpan,
        toastController: { showToast: noop, syncBottomOffset: noop },
        connectivity: { isOnline: () => true, subscribe: () => noop, dispose: noop },
        sound: { play: noop, setMusicPhase: noop, stopMusic: noop },
        pwaInstall: {
          getState: () => ({ canInstall: false, isInstalled: false, isIosManual: false }),
          promptInstall: async () => "dismissed",
          subscribe: () => noop,
          dispose: noop,
        },
        swUpdate: { hasUpdate: () => false, applyUpdate: noop, subscribe: () => noop },
        reloadPage: noop,
        publicBaseUrl: "https://example.test",
        isDisposed: () => false,
        getActiveUiLocale: () => "en",
        getSelectedHomeCountry: () => "IL",
        setSelectedHomeCountry: noop,
        getPreferredAvatar: () => ({ emoji: "🦊", color: "#6366f1" }),
        setPreferredAvatar: noop,
        getPreferredNickname: () => "Host",
        setPreferredNickname: noop,
        getPendingRulePreset: () => null,
        clearPendingRulePreset: noop,
        prefetchDeferredEnglishIfNeeded: noop,
        updateUrlCountryParam: noop,
        updateUrlRoomParam: noop,
        clearUrlDailyParams: noop,
        clearDeepLinkState: noop,
        clearHomeDeepLink: noop,
        clearHomeResumeSession: noop,
        setHomeOffline: noop,
        getIsJoining: () => false,
        getHomeError: () => null,
        setHomeJoinState: noop,
        updateHomeJoinStatus: noop,
        isLocaleRerender: () => false,
        hasMountedHomeView: () => false,
        unmountHomeView: noop,
        showHomeScreen: noop,
        focusMountedScreen: noop,
        resetWindowScroll: noop,
        syncHeaderChrome: noop,
        syncHeaderStatusStrip: noop,
        syncDocumentTitle: noop,
        syncUpdateToastVisibility: noop,
        syncShortcutsChrome: noop,
        handleInstallAction: noop,
        closeActiveModal: noop,
        openDeferredModal: noop,
        getActiveModal: () => null,
        setActiveModal: noop,
        clearActiveModalState: noop,
        bumpModalGeneration: noop,
        openTodayDailySummaryModal: noop,
        openDailyHubModalForCountry: noop,
        openStatsBackupModal: noop,
      } as unknown as AppShellContext;

      const sliced = sliceAppShellContext(shell);
      expect(sliced.dom.root).toBe(dummyEl);
      expect(sliced.services.publicBaseUrl).toBe("https://example.test");
      expect(sliced.profile.getPreferredNickname()).toBe("Host");
      expect(sliced.home.getIsJoining()).toBe(false);
      expect(sliced.chrome.syncHeaderChrome).toBe(noop);
      expect(sliced.modals.closeActiveModal).toBe(noop);
    });

    it("detects core match rule changes and counts active players", () => {
      const a = { ...DEFAULT_GAME_SETTINGS };
      const b = {
        ...DEFAULT_GAME_SETTINGS,
        roundsCount: a.roundsCount === 5 ? (7 as const) : (5 as const),
      };
      expect(didCoreMatchRulesChange(a, a)).toBe(false);
      expect(didCoreMatchRulesChange(a, b)).toBe(true);

      const room = makeRoom();
      expect(countActivePlayers(room)).toBe(2);
      expect(isReactionPhase("lobby")).toBe(true);
      expect(isReactionPhase("results")).toBe(true);
      expect(isReactionPhase("podium")).toBe(true);
      expect(isReactionPhase("input")).toBe(false);
    });
  });

  describe("moderationController", () => {
    it("blocks kicked players by id or normalized nickname until TTL expires or unblocked", () => {
      const state = createInitialSessionState();
      state.screen = "room";
      state.role = "host";
      state.room = makeRoom();

      const headerBlockedPlayersBtn = document.createElement("button");
      const headerBlockedPlayersLabel = document.createElement("span");
      const broadcastHostRoom = vi.fn();
      const showToast = vi.fn();

      const moderation = createModerationController({
        state,
        dom: {
          screenMount: document.createElement("div"),
          modalRoot: document.createElement("div"),
          headerBlockedPlayersBtn,
          headerBlockedPlayersLabel,
        },
        services: {
          toastController: {
            showToast,
            syncBottomOffset: vi.fn(),
            getActiveTag: () => null,
            dismiss: vi.fn(),
          } as never,
          publicBaseUrl: "https://example.test",
          isDisposed: () => false,
        },
        profile: { updateUrlRoomParam: vi.fn() },
        chrome: { syncHeaderChrome: vi.fn(), syncHeaderStatusStrip: vi.fn() },
        modals: {
          openDeferredModal: vi.fn(),
          getActiveModal: () => null,
          setActiveModal: vi.fn(),
          clearActiveModalState: vi.fn(),
        },
        getEffectiveRoomPeerStatus: () => "ready",
        broadcastHostRoom,
        patchActiveRoomView: vi.fn(),
        syncRoomHeaderChrome: vi.fn(),
        deletePendingBotGuess: vi.fn(),
        stopResultsAutoAdvanceIfIneligible: () => false,
        getResultsAutoAdvancePauseReason: () => null,
        clearResultsAutoAdvanceKickPauseReason: vi.fn(),
        maybeAdvanceInputRound: vi.fn(),
      });

      const now = Date.now();
      moderation.kickPlayerFromRoom("p2");
      expect(state.room.players.p2).toBeUndefined();
      expect(moderation.isPlayerBlockedFromRoom("p2", "Other", now)).toBe(true);
      expect(moderation.isPlayerBlockedFromRoom("other_id", "  alice  ", now)).toBe(true);
      expect(moderation.getActiveBlockedPlayers(now)).toHaveLength(1);
      expect(broadcastHostRoom).toHaveBeenCalled();

      // Expires after TTL
      expect(
        moderation.isPlayerBlockedFromRoom("p2", "Alice", now + KICK_BLOCKLIST_TTL_MS + 1),
      ).toBe(false);

      // Re-add and manually unblock
      const restoredPlayer = makeRoom().players.p2;
      if (restoredPlayer) {
        state.room.players.p2 = restoredPlayer;
      }
      moderation.kickPlayerFromRoom("p2");
      expect(moderation.unblockPlayerFromRoom("p2")).toBe(true);
      expect(moderation.getActiveBlockedPlayers()).toHaveLength(0);

      // Toggle streamer mode (hide room code)
      expect(moderation.getHideRoomCode()).toBe(false);
      moderation.toggleHideRoomCode();
      expect(moderation.getHideRoomCode()).toBe(true);
    });
  });

  describe("phaseTimer", () => {
    it("computes remaining duration and pauses/resumes input phase cleanly", () => {
      const state = createInitialSessionState();
      state.screen = "room";
      state.role = "host";
      const now = Date.now();
      state.room = makeRoom({
        phase: "input",
        roundEndsAt: now + 20_000,
        roundTotalDurationMs: 30_000,
      });

      const broadcastHostRoom = vi.fn();
      const pauseBotTimeouts = vi.fn();
      const resumeBotTimeouts = vi.fn();

      const timer = createPhaseTimer({
        state,
        services: { isDisposed: () => false },
        playCue: vi.fn(),
        broadcastHostRoom,
        syncAmbientMusic: vi.fn(),
        beginInputPhase: vi.fn(),
        finalizeRound: vi.fn(async () => {}),
        advanceFromResults: vi.fn(),
        pauseBotTimeouts,
        resumeBotTimeouts,
        fastForwardPendingBots: vi.fn(),
        areAllActiveHumansSubmitted: () => false,
        isBotsFastForwarding: () => false,
      });

      expect(timer.getInputTotalDurationMs(state.room)).toBe(30_000);
      expect(timer.computeSyncedRemainingMs(state.room, now)).toBe(20_000);

      timer.startSyncedPhaseTimer("input", 20_000, 30_000, 1);
      timer.togglePauseRound();
      expect(state.room.isPaused).toBe(true);
      expect(pauseBotTimeouts).toHaveBeenCalledTimes(1);
      expect(broadcastHostRoom).toHaveBeenCalled();

      timer.togglePauseRound();
      expect(state.room.isPaused).toBe(false);
      expect(resumeBotTimeouts).toHaveBeenCalledTimes(1);
      timer.stopPhaseTimer();
    });
  });

  describe("sessionPersistence", () => {
    it("defers host storage saves and view patches while inside a host batch", () => {
      const state = createInitialSessionState();
      state.screen = "room";
      state.role = "host";
      state.room = makeRoom();

      const persistence = createSessionPersistence({
        state,
        services: { isDisposed: () => false },
        computeCurrentRemainingMs: () => 0,
      });

      expect(persistence.isInHostBatch()).toBe(false);
      persistence.setHostBatchDepth(1);
      expect(persistence.isInHostBatch()).toBe(true);

      persistence.broadcastHostRoom({ immediateStorage: true });
      persistence.markHostBatchViewPatch();

      const flags = persistence.consumeHostBatchFlags();
      expect(flags.shouldPersistImmediately).toBe(true);
      expect(flags.shouldPatchView).toBe(true);

      persistence.setHostBatchDepth(0);
      expect(persistence.isInHostBatch()).toBe(false);
    });

    it("debounces non-immediate solo checkpoint writes within 250 ms and skips repeated legacy reads", async () => {
      await matchRecorderLoader.load();
      const state = createInitialSessionState();
      state.screen = "room";
      state.role = "host";
      state.isSoloSession = true;
      state.localPlayerId = "host_ABCD";
      state.hostNickname = "Host";
      state.room = makeRoom({ phase: "input", round: 1 });

      const persistence = createSessionPersistence({
        state,
        services: { isDisposed: () => false },
        computeCurrentRemainingMs: () => 18_000,
      });

      const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
      const getItemSpy = vi.spyOn(Storage.prototype, "getItem");

      // Rapid bot submission burst (3 calls within 160 ms) coalesces into 1 write
      persistence.broadcastHostRoom();
      vi.advanceTimersByTime(80);
      persistence.broadcastHostRoom();
      vi.advanceTimersByTime(80);
      persistence.broadcastHostRoom();

      expect(setItemSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(HOST_STORAGE_DEBOUNCE_MS);
      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(setItemSpy).toHaveBeenCalledWith(
        getSoloCheckpointStorageKey("IL"),
        expect.any(String),
      );
      expect(getItemSpy).toHaveBeenCalledTimes(1);
      expect(getItemSpy).toHaveBeenCalledWith(SOLO_CHECKPOINT_STORAGE_KEY);

      // Subsequent solo save in the same session performs zero legacy localStorage.getItem reads
      setItemSpy.mockClear();
      getItemSpy.mockClear();

      persistence.broadcastHostRoom();
      vi.advanceTimersByTime(HOST_STORAGE_DEBOUNCE_MS);

      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(getItemSpy).not.toHaveBeenCalled();
    });

    it("flushes pending debounced solo saves on immediateStorage and persistSoloDailyCheckpointNow, and respects hostBatchDepth", async () => {
      await matchRecorderLoader.load();
      const state = createInitialSessionState();
      state.screen = "room";
      state.role = "host";
      state.isSoloSession = true;
      state.localPlayerId = "host_ABCD";
      state.hostNickname = "Host";
      state.room = makeRoom({ phase: "input", round: 1 });

      const persistence = createSessionPersistence({
        state,
        services: { isDisposed: () => false },
        computeCurrentRemainingMs: () => 15_000,
      });

      const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

      // Inside a host batch, solo saves are deferred
      persistence.setHostBatchDepth(1);
      persistence.broadcastHostRoom();
      expect(persistence.consumeHostBatchFlags().shouldScheduleStorage).toBe(true);
      expect(setItemSpy).not.toHaveBeenCalled();
      persistence.setHostBatchDepth(0);

      // Schedule debounced save, then flush via immediateStorage: true
      persistence.broadcastHostRoom();
      expect(setItemSpy).not.toHaveBeenCalled();

      persistence.broadcastHostRoom({ immediateStorage: true });
      expect(setItemSpy).toHaveBeenCalledTimes(1);

      // Advancing past debounce window must not double-write
      vi.advanceTimersByTime(HOST_STORAGE_DEBOUNCE_MS);
      expect(setItemSpy).toHaveBeenCalledTimes(1);

      // Schedule another debounced save, then flush via persistSoloDailyCheckpointNow (unload/pagehide)
      setItemSpy.mockClear();
      persistence.broadcastHostRoom();
      expect(setItemSpy).not.toHaveBeenCalled();

      expect(persistence.persistSoloDailyCheckpointNow()).toBe(true);
      expect(setItemSpy).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(HOST_STORAGE_DEBOUNCE_MS);
      expect(setItemSpy).toHaveBeenCalledTimes(1);
    });

    it("cancels pending debounced solo saves on clearActiveSoloDailyCheckpoint, cancelPendingHostStorageSave, and podium transition", async () => {
      await matchRecorderLoader.load();
      const state = createInitialSessionState();
      state.screen = "room";
      state.role = "host";
      state.isSoloSession = true;
      state.localPlayerId = "host_ABCD";
      state.hostNickname = "Host";
      state.room = makeRoom({ phase: "input", round: 1 });

      const persistence = createSessionPersistence({
        state,
        services: { isDisposed: () => false },
        computeCurrentRemainingMs: () => 12_000,
      });

      const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

      persistence.broadcastHostRoom();
      persistence.clearActiveSoloDailyCheckpoint();
      vi.advanceTimersByTime(HOST_STORAGE_DEBOUNCE_MS);
      expect(setItemSpy).not.toHaveBeenCalled();

      persistence.broadcastHostRoom();
      persistence.cancelPendingHostStorageSave();
      vi.advanceTimersByTime(HOST_STORAGE_DEBOUNCE_MS);
      expect(setItemSpy).not.toHaveBeenCalled();

      persistence.broadcastHostRoom();
      state.room.phase = "podium";
      persistence.broadcastHostRoom({ immediateStorage: true });
      vi.advanceTimersByTime(HOST_STORAGE_DEBOUNCE_MS);
      expect(setItemSpy).not.toHaveBeenCalled();
    });
  });
});
