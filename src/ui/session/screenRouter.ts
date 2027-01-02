/**
 * Thin in-room screen router coordinator composing three focused domain sub-modules:
 * - `lobbyScreenMount.ts`: lobby screen mount builder and lobby mutations
 * - `matchScreenMounts.ts`: countdown, input, results, and podium screen mounts
 * - `roomChromeAndShortcuts.ts`: header chrome sync, host shortcuts, PWA install, locale rerender
 *
 * Owns `screenMountGeneration`, recovery card mounting, ambient music sync,
 * `unmountCurrentView`, view patching, and `syncScreenView`.
 */

import type { NameDatabase } from "@/engine/database";
import { t } from "@/i18n";
import type { loadPlayerSession } from "@/network/storage/sessions";
import { setRumScreenPhase } from "@/telemetry/bootBridge";
import {
  type AudioCue,
  type GameCountry,
  getOwnRecordValue,
  type PeerStatus,
  type PlayerAvatar,
  type ReactionEmoji,
  type RoomState,
  type RoundPhase,
} from "@/types";
import { createScreenRecoveryCard } from "../components/screenRecoveryCard";
import { stopActiveConfetti } from "../confettiStop";
import { syncSingleKeyShortcutsInTree } from "../dom";
import type { BlockedPlayerInfo } from "../screens/lobby";
import type { ResultsAutoAdvancePauseReason } from "../screens/results";
import { createLobbyScreenMount } from "./lobbyScreenMount";
import { createMatchScreenMounts } from "./matchScreenMounts";
import { createRoomChromeAndShortcuts } from "./roomChromeAndShortcuts";
import type {
  CreateHostSessionOptions,
  MountedRoomView,
  PhaseMountContext,
  SessionChromeBridge,
  SessionDomRefs,
  SessionHomeBridge,
  SessionModalBridge,
  SessionProfileBridge,
  SessionServices,
  SessionState,
} from "./types";

interface ScreenRouterDeps {
  state: SessionState;
  dom: SessionDomRefs;
  services: SessionServices;
  profile: Pick<
    SessionProfileBridge,
    | "setSelectedHomeCountry"
    | "getPreferredAvatar"
    | "setPreferredAvatar"
    | "setPreferredNickname"
    | "updateUrlCountryParam"
    | "updateUrlRoomParam"
  >;
  home: Pick<
    SessionHomeBridge,
    "isLocaleRerender" | "hasMountedHomeView" | "unmountHomeView" | "showHomeScreen"
  >;
  chrome: SessionChromeBridge;
  modals: Pick<
    SessionModalBridge,
    "getActiveModal" | "openDailyHubModalForCountry" | "openStatsBackupModal"
  >;
  playCue: (cue: AudioCue, stepIndex?: number) => void;
  database: {
    ensureHostDb: (country?: GameCountry) => Promise<NameDatabase>;
    getNamesDbLoadErrToast: () => string;
    relocalizeDefaultNickname: (value: string) => string | null;
    syncStoredPlayerNicknames: (targetRoom: RoomState) => void;
    relocalizeHostBots: (
      country: GameCountry,
      onAsyncApplied: () => void,
      failureStage: "country_relocalize" | "locale_relocalize",
    ) => boolean;
  };
  overlays: {
    getEffectiveRoomPeerStatus: () => PeerStatus;
    handleHostReconnect: () => void;
    syncHostStatusBanner: () => void;
    sendLocalReaction: (emoji: ReactionEmoji) => void;
    clearReactionOverlay: () => void;
    hasReconnectOverlay: () => boolean;
    rerenderReconnectOverlayForLocale: () => void;
  };
  persistence: {
    isInHostBatch: () => boolean;
    markHostBatchViewPatch: () => void;
    broadcastHostRoom: (options?: { immediateStorage?: boolean }) => void;
    patchCurrentPlayerSession: (
      patch: Partial<
        Pick<
          NonNullable<ReturnType<typeof loadPlayerSession>>,
          "avatarEmoji" | "avatarColor" | "nickname"
        >
      >,
    ) => void;
  };
  bots: {
    addBotsToRoom: (count: number) => void;
    flushPendingBotGuesses: (
      activeDb?: NameDatabase | null,
      allowDuringFinalizing?: boolean,
    ) => void;
  };
  timer: {
    hasActivePhaseTimer: () => boolean;
    getRoundExtensionsUsed: () => number;
    getResultsRevealCompletedToken: () => number;
    setResultsRevealCompletedToken: (token: number) => void;
    getResultsAutoAdvancePauseReason: () => ResultsAutoAdvancePauseReason | null;
    computeCurrentRemainingMs: () => number;
    getInputTotalDurationMs: (target: RoomState) => number;
    canAutoAdvanceFromResults: (targetRoom: RoomState) => boolean;
    togglePauseRound: () => void;
    extendRoundTimer: () => void;
    startResultsAutoAdvanceIfEligible: () => void;
    pauseResultsAutoAdvance: (reason?: ResultsAutoAdvancePauseReason) => void;
    clearResultsAutoAdvanceKickPauseReason: () => void;
    togglePauseResultsAutoAdvance: () => void;
    extendResultsAutoAdvance: () => void;
  };
  moderation: {
    getHideRoomCode: () => boolean;
    getActiveBlockedPlayers: () => BlockedPlayerInfo[];
    syncBlockedPlayersChrome: () => void;
    unblockPlayerFromRoom: (playerId: string) => boolean;
    unblockAllPlayersFromRoom: () => void;
    toggleRoomLock: () => void;
    toggleHideRoomCode: () => void;
    kickPlayerFromRoom: (playerId: string) => void;
    renamePlayerInRoom?: (playerId: string, nickname: string) => void;
    rerollPlayerNicknameInRoom?: (playerId: string) => void;
    closeInviteModalIfInLobby: (isLobbyPhase: boolean) => void;
    updateInviteModalSpectators: (allowed: boolean) => void;
  };
  rounds: {
    ensureHostPlayer: (targetRoom: RoomState, enabled: boolean, rawNick: string) => void;
    startRound: (targetRound?: number) => void;
    recordHostSubmission: (playerId: string, targetRound: number, rawGuess: string) => void;
    returnPlayerFromAfk?: (playerId: string) => boolean;
    finalizeRound: (options?: {
      flushPendingBots?: boolean;
      allowRetry?: boolean;
    }) => Promise<void>;
    retryFinalizeRound: () => void;
    skipFailedRound: () => void;
    advanceFromResults: () => void;
    autoBalanceAndContinue?: () => void;
    endMatchEarly?: () => void;
    restartSameRoom: () => void;
  };
  lifecycle: {
    clearSeatClaimTimeout: () => void;
    pushRoomHistoryGuard: () => void;
    isRelayFailoverActive: () => boolean;
    leaveToHome: () => void;
    exitRoomToHome: () => void;
    requestRoomExit: () => void;
    handleManualHostTransfer: (targetPlayerId: string) => void;
    claimOpenSeat: (nextNickname?: string, nextAvatar?: PlayerAvatar) => boolean;
    createHostSession: (options: CreateHostSessionOptions) => void;
    startDailyChallengeSession: (country?: GameCountry, targetDateKey?: string) => void;
  };
}

export function createScreenRouter(deps: ScreenRouterDeps) {
  const {
    state,
    dom,
    services,
    profile,
    home,
    chrome,
    modals,
    playCue,
    database,
    overlays,
    persistence,
    bots,
    timer,
    moderation,
    rounds,
    lifecycle,
  } = deps;
  const showToast = services.toastController.showToast;

  let screenMountGeneration = 0;

  const bumpScreenMountGeneration = (): void => {
    screenMountGeneration += 1;
  };

  const unmountCurrentView = (): void => {
    lifecycle.clearSeatClaimTimeout();
    home.unmountHomeView();
    state.mountedView?.lobby?.dispose();
    state.mountedView?.input?.dispose();
    state.mountedView?.results?.dispose();
    state.mountedView?.podium?.dispose?.();
    state.mountedView?.recovery?.dispose();
    state.mountedView = null;
    overlays.clearReactionOverlay();
    stopActiveConfetti();
    services.toastController.handleScreenUnmount();
  };

  const notifyExistingScreenRecoveryError = (recoveryKey: string): boolean => {
    if (state.mountedView?.key !== recoveryKey || !state.mountedView.recovery) {
      return false;
    }
    state.mountedView.recovery.setBusy(false);
    state.mountedView.recovery.resetAnnouncement();
    state.mountedView.recovery.announceError();
    showToast(t("app.screenLoadErr"));
    return true;
  };

  const showSessionLoadRecovery = (recoveryKey: string, onRetry: () => void): void => {
    if (notifyExistingScreenRecoveryError(recoveryKey)) {
      return;
    }
    const hadPreviousView = state.mountedView !== null || home.hasMountedHomeView();
    const recoveryView = createScreenRecoveryCard({
      onRetry: () => {
        if (services.isDisposed()) return;
        recoveryView.setBusy(true);
        onRetry();
      },
      onReturnHome: () => {
        services.sound.unlock();
        lifecycle.leaveToHome();
      },
      onReloadPage: () => {
        services.reloadPage();
      },
    });
    unmountCurrentView();
    dom.screenMount.replaceChildren(recoveryView.element);
    state.mountedView = {
      key: recoveryKey,
      screen: "room",
      phase: "lobby",
      round: 0,
      recovery: recoveryView,
    };
    chrome.resetWindowScroll();
    chrome.focusMountedScreen(hadPreviousView);
    recoveryView.announceError();
    showToast(t("app.screenLoadErr"));
  };

  const applyActiveRoomViewPatch = (): void => {
    if (!state.room || !state.mountedView || state.mountedView.screen !== "room") return;
    chrome.syncHeaderChrome();
    if (state.room.phase === "lobby" && state.mountedView.lobby) {
      state.mountedView.lobby.patch(
        state.room,
        overlays.getEffectiveRoomPeerStatus(),
        state.role === "host" && !state.isSoloSession ? moderation.getActiveBlockedPlayers() : [],
      );
    } else if (
      (state.room.phase === "input" || state.room.phase === "finalizing") &&
      state.mountedView.input
    ) {
      state.mountedView.input.patchRoom(state.room);
    } else if (state.room.phase === "results" && state.mountedView.results) {
      state.mountedView.results.patch(state.room);
    } else if (state.room.phase === "podium" && state.mountedView.podium) {
      state.mountedView.podium.patch(state.room);
    }
  };

  const patchActiveRoomView = (): void => {
    if (persistence.isInHostBatch()) {
      persistence.markHostBatchViewPatch();
      return;
    }
    applyActiveRoomViewPatch();
  };

  const patchInputRoomView = (): void => {
    if (!state.room) return;
    if (persistence.isInHostBatch()) {
      persistence.markHostBatchViewPatch();
      return;
    }
    state.mountedView?.input?.patchRoom(state.room);
  };

  const syncAmbientMusic = (): void => {
    const isHostOrSolo =
      state.screen === "room" &&
      state.room !== null &&
      (state.role === "host" || state.isSoloSession);
    if (!isHostOrSolo || !state.room || state.room.isPaused) {
      services.sound.stopMusic();
      return;
    }
    if (state.room.phase === "lobby") {
      services.sound.setMusicTrack("lobby");
    } else if (state.room.phase === "input") {
      services.sound.setMusicTrack("input");
    } else {
      services.sound.stopMusic();
    }
  };

  const lobbyMount = createLobbyScreenMount({
    state,
    services,
    profile,
    database,
    overlays,
    persistence,
    bots,
    moderation,
    rounds,
    lifecycle,
  });

  const matchMounts = createMatchScreenMounts({
    state,
    services,
    home,
    chrome,
    modals,
    playCue,
    overlays,
    bots,
    timer,
    moderation,
    rounds,
    lifecycle,
  });

  const syncScreenView = (): void => {
    const shouldPauseAurora =
      state.screen !== "home" && state.room !== null && state.room.phase !== "lobby";
    dom.auroraLayer.dataset.auroraPaused = shouldPauseAurora ? "true" : "false";
    chrome.syncHeaderChrome();
    chrome.syncDocumentTitle();
    setRumScreenPhase(state.screen, state.room?.phase ?? null);
    services.swUpdate.setScreenPhase(state.screen, state.room?.phase ?? null);
    syncAmbientMusic();

    if (state.screen === "home" || !state.room) {
      screenMountGeneration += 1;
      unmountCurrentView();
      home.showHomeScreen();
      return;
    }

    if (!state.hasRoomHistoryGuard) {
      lifecycle.pushRoomHistoryGuard();
    }

    // Keep InputView mounted across `input` -> `finalizing` so DOM never flashes
    const effectivePhase: RoundPhase =
      state.room.phase === "finalizing" ? "input" : state.room.phase;
    const sessionMode = state.isSoloSession ? "solo" : "party";
    const viewKey = `room:${state.room.code}:${effectivePhase}:${state.room.round}:${state.role}:${sessionMode}`;

    if (state.mountedView?.key === viewKey) {
      screenMountGeneration += 1;
      patchActiveRoomView();
      return;
    }

    const isSeatClaimRemount =
      state.role === "player" &&
      state.mountedView?.key ===
        `room:${state.room.code}:${effectivePhase}:${state.room.round}:spectator:${sessionMode}`;

    const mountGen = ++screenMountGeneration;

    const toggleLocalPlayerReady = (
      expectedPhase: "lobby" | "podium",
      ready: boolean,
      patchView: (nextRoom: RoomState) => void,
    ): void => {
      if (state.room?.phase !== expectedPhase) return;
      if (state.role !== "player" || !state.localPlayerId || !state.clientTransport) return;
      const sent = state.clientTransport.setReady?.(ready);
      if (sent === false) {
        showToast(t("app.readySendFailed"));
        return;
      }
      const selfPlayer = getOwnRecordValue(state.room.players, state.localPlayerId);
      if (selfPlayer && !selfPlayer.isHost && !selfPlayer.isBot) {
        selfPlayer.ready = ready;
        patchView(state.room);
      }
    };

    const finishRoomMount = (nextView: MountedRoomView, element: HTMLElement): void => {
      const hadPreviousView = state.mountedView !== null || home.hasMountedHomeView();
      unmountCurrentView();
      dom.screenMount.replaceChildren(element);
      syncSingleKeyShortcutsInTree(dom.screenMount, services.isSingleKeyShortcutsEnabled());
      state.mountedView = nextView;
      chrome.resetWindowScroll();
      chrome.focusMountedScreen(hadPreviousView);
      chrome.syncUpdateToastVisibility();
    };

    const isMountCurrent = (): boolean => {
      if (
        services.isDisposed() ||
        mountGen !== screenMountGeneration ||
        state.screen !== "room" ||
        !state.room
      ) {
        return false;
      }
      const currentEffective: RoundPhase =
        state.room.phase === "finalizing" ? "input" : state.room.phase;
      return currentEffective === effectivePhase;
    };

    const recoveryKey = `recovery:${viewKey}`;

    const handleScreenLoadError = (): void => {
      if (!isMountCurrent() || !state.room) return;
      if (notifyExistingScreenRecoveryError(recoveryKey)) {
        return;
      }
      const recoveryView = createScreenRecoveryCard({
        onRetry: () => {
          if (services.isDisposed() || state.screen !== "room" || !state.room) return;
          recoveryView.setBusy(true);
          syncScreenView();
        },
        onReturnHome: () => {
          services.sound.unlock();
          lifecycle.exitRoomToHome();
        },
        onReloadPage: () => {
          services.reloadPage();
        },
      });
      finishRoomMount(
        {
          key: recoveryKey,
          screen: "room",
          phase: effectivePhase,
          round: state.room.round,
          recovery: recoveryView,
        },
        recoveryView.element,
      );
      recoveryView.announceError();
      showToast(t("app.screenLoadErr"));
    };

    const ctx: PhaseMountContext = {
      viewKey,
      isSeatClaimRemount,
      isMountCurrent,
      finishRoomMount,
      handleScreenLoadError,
      toggleLocalPlayerReady,
    };

    switch (effectivePhase) {
      case "lobby":
        lobbyMount.mountLobbyScreen(ctx);
        return;
      case "countdown":
        matchMounts.mountCountdownScreen(ctx);
        return;
      case "input":
        matchMounts.mountInputScreen(ctx);
        return;
      case "results":
        matchMounts.mountResultsScreen(ctx);
        return;
      case "podium":
        matchMounts.mountPodiumScreen(ctx);
        return;
    }
  };

  const roomChrome = createRoomChromeAndShortcuts({
    state,
    dom,
    services,
    profile,
    chrome,
    modals,
    database,
    overlays,
    persistence,
    timer,
    moderation,
    rounds,
    unmountCurrentView,
    syncScreenView,
    patchActiveRoomView,
  });

  return {
    bumpScreenMountGeneration,
    unmountCurrentView,
    showSessionLoadRecovery,
    applyActiveRoomViewPatch,
    patchActiveRoomView,
    patchInputRoomView,
    syncAmbientMusic,
    syncScreenView,
    syncRoomHeaderChrome: roomChrome.syncRoomHeaderChrome,
    handleGlobalKeyDown: roomChrome.handleGlobalKeyDown,
    handlePwaInstallChange: roomChrome.handlePwaInstallChange,
    handleLocaleChange: roomChrome.handleLocaleChange,
  };
}
